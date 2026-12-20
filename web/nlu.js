// Browser port of aria/nlu: the intent classifier, the slot extractors and the
// spoken-arithmetic evaluator. Kept close to the Python so the two can be
// compared line by line. Works in the page and in Node (for web/check.mjs).

(function (root) {
  "use strict";

  // ---------------------------------------------------------------------
  // intent classifier (aria/nlu/classifier.py)

  const WORD_RE = /[\p{L}\p{N}\p{M}_]+/gu;

  function wordNgrams(text, [lo, hi]) {
    const tokens = (text.match(WORD_RE) || []).filter((t) => Array.from(t).length >= 2);
    const out = [];
    for (let n = lo; n <= hi; n++) {
      for (let i = 0; i + n <= tokens.length; i++) out.push(tokens.slice(i, i + n).join(" "));
    }
    return out;
  }

  // same loop as sklearn's _char_wb_ngrams
  function charWbNgrams(text, [lo, hi]) {
    const out = [];
    for (const raw of text.split(/\s+/)) {
      if (!raw) continue;
      const w = Array.from(" " + raw + " ");
      for (let n = lo; n <= hi; n++) {
        let offset = 0;
        out.push(w.slice(0, n).join(""));
        while (offset + n < w.length) {
          offset += 1;
          out.push(w.slice(offset, offset + n).join(""));
        }
        if (offset === 0) break;
      }
    }
    return out;
  }

  class IntentModel {
    constructor(spec) {
      this.classes = spec.classes;
      this.threshold = spec.threshold;
      this.intercept = spec.intercept;
      this.scales = spec.scales;
      this.k = spec.classes.length;
      this.blocks = [];
      let offset = 0;
      for (const b of spec.blocks) {
        const index = new Map();
        b.terms.forEach((t, i) => index.set(t, i));
        this.blocks.push({ ...b, index, offset });
        offset += b.terms.length;
      }
      const bin = typeof atob === "function"
        ? Uint8Array.from(atob(spec.weights), (c) => c.charCodeAt(0))
        : Uint8Array.from(Buffer.from(spec.weights, "base64"));
      this.weights = new Int8Array(bin.buffer);
    }

    scores(text) {
      const k = this.k;
      const acc = new Float64Array(k);
      const lower = text.toLowerCase();
      for (const b of this.blocks) {
        const grams = b.analyzer === "char_wb" ? charWbNgrams(lower, b.ngram_range) : wordNgrams(lower, b.ngram_range);
        const counts = new Map();
        for (const g of grams) {
          const i = b.index.get(g);
          if (i !== undefined) counts.set(i, (counts.get(i) || 0) + 1);
        }
        let norm = 0;
        const vals = [];
        for (const [i, c] of counts) {
          const v = (1 + Math.log(c)) * b.idf[i];
          vals.push([i, v]);
          norm += v * v;
        }
        norm = Math.sqrt(norm) || 1;
        for (const [i, v] of vals) {
          const row = (b.offset + i) * k;
          const x = v / norm;
          for (let j = 0; j < k; j++) acc[j] += x * this.weights[row + j];
        }
      }
      return Array.from(acc, (a, j) => a * this.scales[j] + this.intercept[j]);
    }

    predictProba(text) {
      const z = this.scores(text);
      const m = Math.max(...z);
      const e = z.map((v) => Math.exp(v - m));
      const s = e.reduce((a, b) => a + b, 0);
      return e.map((v) => v / s);
    }

    predictOne(text, topK = 3) {
      const p = this.predictProba(text);
      const order = p.map((v, i) => i).sort((a, b) => p[b] - p[a]).slice(0, topK);
      const top = order.map((i) => [this.classes[i], p[i]]);
      let [intent, conf] = top[0];
      if (conf < this.threshold || intent === "oos") intent = "oos";
      return { intent, confidence: conf, top };
    }
  }

  // ---------------------------------------------------------------------
  // slots (aria/nlu/slots.py)

  const NUM_WORDS = {
    a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8,
    nine: 9, ten: 10, fifteen: 15, twenty: 20, thirty: 30, forty: 40, "forty five": 45,
    fifty: 50, sixty: 60, ninety: 90, "half an": 0.5, "half a": 0.5,
  };
  const UNIT_SECONDS = { second: 1, minute: 60, hour: 3600 };
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const NUM_ALT = Object.keys(NUM_WORDS).sort((a, b) => b.length - a.length).map(esc).join("|");
  const DURATION_RE = new RegExp(
    `(\\d+(?:\\.\\d+)?|\\b(?:${NUM_ALT}))\\s*(hours?|hrs?|minutes?|mins?|seconds?|secs?)\\b`, "g");
  const CLOCK_RE = /\b(\d{1,2})(?:[:. ](\d{2}))?\s*(a\.?m\.?|p\.?m\.?)?(?=\s|$|[^\w])/g;

  function durationSeconds(text) {
    const t = text.toLowerCase();
    let total = 0;
    let found = false;
    for (const m of t.matchAll(DURATION_RE)) {
      let unit = m[2].replace(/s$/, "");
      unit = { hr: "hour", min: "minute", sec: "second" }[unit] || unit;
      const n = /^\d/.test(m[1]) ? parseFloat(m[1]) : NUM_WORDS[m[1]];
      total += n * UNIT_SECONDS[unit];
      found = true;
    }
    if (!found && /\bhalf an hour\b/.test(t)) return 1800;
    return found ? Math.trunc(total) : null;
  }

  function clockTime(text, now = new Date()) {
    let t = text.toLowerCase();
    t = t.replace(/\bin the (morning)\b/g, "am");
    t = t.replace(/\b(in the (evening|afternoon)|at night|tonight)\b/g, "pm");
    t = t.replace(/noon/g, "12 pm").replace(/midnight/g, "12 am");
    let best = null;
    for (const m of t.matchAll(CLOCK_RE)) {
      let h = parseInt(m[1], 10);
      const mins = parseInt(m[2] || "0", 10);
      const ampm = (m[3] || "").replace(/\./g, "");
      if (!ampm && m[2] === undefined) {
        if (!/\b(at|for)\s+$/.test(t.slice(0, m.index))) continue;
      }
      if (ampm === "pm" && h !== 12) h += 12;
      else if (ampm === "am" && h === 12) h = 0;
      if (!(h >= 0 && h <= 23 && mins >= 0 && mins <= 59)) continue;
      best = [h, mins];
    }
    if (!best) return null;
    const target = new Date(now);
    target.setHours(best[0], best[1], 0, 0);
    if (target <= now) target.setDate(target.getDate() + 1);
    return target;
  }

  const CITY_RE = /\b(?:in|for|at|of|around)\s+([a-z][a-z .'-]*?)(?:\s+(?:today|tomorrow|tonight|now|right now|this week|please))?\s*\??$/;
  const titleCase = (s) => s.replace(/[a-z]+/g, (w) => w[0].toUpperCase() + w.slice(1));

  function city(text) {
    const m = CITY_RE.exec(text.toLowerCase().trim());
    if (!m) return null;
    const c = m[1].replace(/^[ .]+|[ .]+$/g, "");
    if (["the", "it", "there", "here", "outside", "the morning", "the evening"].includes(c)) return null;
    return titleCase(c);
  }

  function reminderText(text) {
    const m = /\bremind me (?:to|about|that)\s+(.+)/i.exec(text);
    if (!m) return null;
    const body = m[1].split(/\s+(?:in|after|at)\s+(?:\d|a\b|an\b|half|one|two|three|five|ten|fifteen|twenty|thirty)/)[0];
    return body.replace(/^[ .?!]+|[ .?!]+$/g, "") || null;
  }

  const DEF_RE = /^(?:.*?\b)?(?:wikipedia|define|definition of|meaning of|what does|who is|who was|what is an?|what is the|what's an?|tell me about|look up|search wikipedia for)\s+(.+?)(?:\s+mean)?(?:\s+on wikipedia)?\s*\??$/;

  function topic(text) {
    let t = text.toLowerCase().trim();
    t = t.replace(/\s+(on|from|using) wikipedia$/, "");
    const m = DEF_RE.exec(t);
    if (m) return m[1].replace(/^[ .?]+|[ .?]+$/g, "") || null;
    t = t.replace(/\bwikipedia\b/g, "").trim();
    return t || null;
  }

  function searchQuery(text) {
    const m = /(?:search(?: the web| google| online)?(?: for)?|google|look up)\s+(.+)/i.exec(text);
    return m ? m[1].replace(/^[ .?]+|[ .?]+$/g, "") : null;
  }

  function song(text) {
    const m = /\bplay\s+(?:me\s+)?(?:some\s+)?(.+?)(?:\s+on\s+(?:youtube|spotify))?\s*$/i.exec(text);
    if (!m) return null;
    const s = m[1].replace(/^[ .]+|[ .]+$/g, "");
    return ["music", "a song", "something", "songs"].includes(s.toLowerCase()) ? null : s;
  }

  function website(text) {
    const m = /\b(?:open|launch|go to|visit)\s+(?:up\s+)?(?:the\s+)?([\w.-]+)/i.exec(text);
    return m ? m[1].toLowerCase() : null;
  }

  function volumeDirection(text) {
    const t = text.toLowerCase();
    if (/\b(up|louder|increase|raise|higher|turn it up)\b/.test(t)) return "up";
    if (/\b(down|quieter|softer|decrease|lower|reduce)\b/.test(t)) return "down";
    if (/\b(mute|silence)\b/.test(t)) return "mute";
    return null;
  }

  function emailAddress(text) {
    const m = /[\w.+-]+@[\w-]+\.[\w.-]+/.exec(text);
    return m ? m[0] : null;
  }

  function extract(intent, text, now) {
    const out = {};
    const set = (k, v) => { if (v) out[k] = v; };
    if (intent === "weather") set("city", city(text));
    else if (intent === "reminder" || intent === "timer") {
      const d = durationSeconds(text);
      if (d) out.seconds = d;
      else set("at", clockTime(text, now));
      if (intent === "reminder") set("message", reminderText(text));
    } else if (intent === "alarm") set("at", clockTime(text, now));
    else if (intent === "definition") set("topic", topic(text));
    else if (intent === "web_search") set("query", searchQuery(text));
    else if (intent === "play_music") set("song", song(text));
    else if (intent === "open_website") set("site", website(text));
    else if (intent === "volume") set("direction", volumeDirection(text));
    else if (intent === "send_email") set("to", emailAddress(text));
    else if (intent === "calculator") out.expression = text;
    return out;
  }

  // ---------------------------------------------------------------------
  // calculator (aria/calc.py). No eval: a small recursive-descent parser
  // that only knows numbers, + - * / // % **, sqrt() and brackets.

  const WORD_OPS = [
    [/\bmultiplied by\b/g, "*"], [/\bdivided by\b/g, "/"], [/\bto the power of\b/g, "**"],
    [/\bsquare root of\b/g, "sqrt "], [/\bsquared\b/g, "**2"], [/\bcubed\b/g, "**3"],
    [/\bpercent of\b/g, "/100*"], [/\bplus\b/g, "+"], [/\bminus\b/g, "-"], [/\btimes\b/g, "*"],
    [/\bx\b/g, "*"], [/\bover\b/g, "/"], [/\bmod(ulo)?\b/g, "%"],
  ];
  const NUMBER_WORDS = {
    zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9,
    ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16,
    seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20, thirty: 30, forty: 40, fifty: 50,
    sixty: 60, seventy: 70, eighty: 80, ninety: 90, hundred: 100,
  };
  const NUMBER_WORD_RE = new RegExp(`\\b(${Object.keys(NUMBER_WORDS).join("|")})\\b`, "g");

  function normalise(text) {
    let t = text.toLowerCase();
    t = t.replace(/^(hey aria,?\s*)?(please\s+)?(calculate|compute|what is|what's|whats)\s+/, "");
    t = t.replace(/\?/g, "").replace(/,/g, "");
    for (const [re, repl] of WORD_OPS) t = t.replace(re, ` ${repl} `);
    t = t.replace(NUMBER_WORD_RE, (m, w) => String(NUMBER_WORDS[w]));
    t = t.replace(/sqrt\s+([\d.]+)/g, "sqrt($1)");
    return t.replace(/\s+/g, " ").trim();
  }

  class CalcError extends Error {}

  function evaluate(text) {
    const expr = normalise(text);
    if (!expr) throw new CalcError("empty expression");
    const toks = expr.match(/\d+\.?\d*|\.\d+|\*\*|\/\/|[-+*/%()]|sqrt|\S/g) || [];
    let pos = 0;
    const peek = () => toks[pos];
    const take = (t) => { if (toks[pos] === t) { pos++; return true; } return false; };

    function atom() {
      const t = toks[pos++];
      if (t === undefined) throw new CalcError("unexpected end");
      if (/^[\d.]/.test(t)) return parseFloat(t);
      if (t === "(") { const v = sum(); if (!take(")")) throw new CalcError("missing )"); return v; }
      if (t === "sqrt") {
        if (!take("(")) throw new CalcError("sqrt needs brackets");
        const v = sum();
        if (!take(")")) throw new CalcError("missing )");
        if (v < 0) throw new CalcError("math domain error");
        return Math.sqrt(v);
      }
      throw new CalcError(`can't parse ${t}`);
    }
    function power() {
      const base = atom();
      if (take("**")) {
        const e = unary();
        if (Math.abs(e) > 100) throw new CalcError("exponent too large");
        return base ** e;
      }
      return base;
    }
    function unary() {
      if (take("-")) return -unary();
      if (take("+")) return unary();
      return power();
    }
    function product() {
      let v = unary();
      for (;;) {
        const op = peek();
        if (!["*", "/", "//", "%"].includes(op)) return v;
        pos++;
        const r = unary();
        if (op === "*") v *= r;
        else {
          if (r === 0) throw new CalcError("division by zero");
          if (op === "/") v /= r;
          else if (op === "//") v = Math.floor(v / r);
          else v = ((v % r) + r) % r;
        }
      }
    }
    function sum() {
      let v = product();
      for (;;) {
        if (take("+")) v += product();
        else if (take("-")) v -= product();
        else return v;
      }
    }
    const v = sum();
    if (pos !== toks.length) throw new CalcError(`can't parse ${expr}`);
    return v;
  }

  function formatNumber(x) {
    if (Number.isInteger(x)) return String(x);
    return String(Number(x.toPrecision(6)));
  }

  const api = {
    IntentModel, extract, durationSeconds, clockTime, emailAddress, volumeDirection, website,
    calc: { evaluate, normalise, formatNumber, CalcError },
  };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.AriaNLU = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
