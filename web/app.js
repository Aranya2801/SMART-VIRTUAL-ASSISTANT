// The dialogue manager and skills from aria/assistant.py and aria/skills.py,
// rewritten for a web page. The intent model is the same one the desktop app
// uses (exported by web/export_model.py). Things a browser tab can't do
// (system volume, screenshots, sending mail) say so instead of pretending.

(function () {
  "use strict";
  const { IntentModel, extract, durationSeconds, clockTime, emailAddress, volumeDirection, website, calc } = window.AriaNLU;

  const DEFAULT_CITY = "Kolkata";
  // the deploy workflow tags script URLs with ?v=<commit>; reuse it for the model
  const VERSION = (document.currentScript && new URL(document.currentScript.src).searchParams.get("v")) || "";

  const YES = /^(yes|yeah|yep|yup|sure|ok(ay)?|do it|go ahead|please do|send it|correct)\b/i;
  const NO = /^(no|nope|nah|cancel|don'?t|stop|never ?mind)\b/i;
  const NEVERMIND = /^(never ?mind|forget it|cancel( that)?)[.!]?$/i;
  const CANCEL = /^(cancel|never ?mind|forget it|stop)\b/i;
  const LIST_JOBS = /\b(what|which|list|show)\b.*\b(reminders?|alarms?|timers?)\b/i;
  const CANCEL_JOBS = /\b(cancel|delete|remove|clear)\b.*\b(all )?(reminders?|alarms?|timers?)\b/i;

  const SITES = {
    google: "https://www.google.com", youtube: "https://www.youtube.com", gmail: "https://mail.google.com",
    github: "https://github.com", linkedin: "https://www.linkedin.com", stackoverflow: "https://stackoverflow.com",
    stack: "https://stackoverflow.com", reddit: "https://www.reddit.com", wikipedia: "https://en.wikipedia.org",
    netflix: "https://www.netflix.com", amazon: "https://www.amazon.in", spotify: "https://open.spotify.com",
    whatsapp: "https://web.whatsapp.com", twitter: "https://x.com", x: "https://x.com",
    instagram: "https://www.instagram.com",
  };

  const JOKES = [
    ["Why do programmers prefer dark mode?", "Because light attracts bugs."],
    ["Why did the developer go broke?", "He used up all his cache."],
    ["How many programmers does it take to change a light bulb?", "None. That's a hardware problem."],
    ["What's a computer's favourite snack?", "Microchips."],
    ["Why was the maths book sad?", "It had too many problems."],
    ["I told my laptop I needed a break.", "It said no problem, it would go to sleep."],
    ["Why don't scientists trust atoms?", "They make up everything."],
  ];
  const QUOTES = [
    "Small steps every day add up. - unknown",
    "It always seems impossible until it's done. - Nelson Mandela",
    "The secret of getting ahead is getting started. - Mark Twain",
    "Don't watch the clock; do what it does. Keep going. - Sam Levenson",
    "Done is better than perfect. - Sheryl Sandberg",
    "You don't have to be great to start, but you have to start to be great. - Zig Ziglar",
  ];
  const OFFLINE_FACTS = [
    "Honey found in ancient Egyptian tombs was still edible.",
    "Octopuses have three hearts.",
    "The first computer bug was an actual moth, found in a Harvard Mark II relay in 1947.",
    "A day on Venus is longer than a year on Venus.",
  ];
  // WMO weather codes used by Open-Meteo
  const WMO = {
    0: "clear sky", 1: "mostly clear skies", 2: "some clouds", 3: "overcast skies", 45: "fog", 48: "freezing fog",
    51: "light drizzle", 53: "drizzle", 55: "heavy drizzle", 56: "freezing drizzle", 57: "freezing drizzle",
    61: "light rain", 63: "rain", 65: "heavy rain", 66: "freezing rain", 67: "freezing rain",
    71: "light snow", 73: "snow", 75: "heavy snow", 77: "snow grains", 80: "light showers", 81: "showers",
    82: "heavy showers", 85: "snow showers", 86: "heavy snow showers", 95: "a thunderstorm",
    96: "a thunderstorm with hail", 99: "a thunderstorm with hail",
  };

  const pick = (xs) => xs[Math.floor(Math.random() * xs.length)];
  const sayTime = (d) => d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
  function sayDuration(seconds) {
    const h = Math.floor(seconds / 3600), m = Math.floor((seconds % 3600) / 60), s = seconds % 60;
    const parts = [];
    if (h) parts.push(`${h} hour${h !== 1 ? "s" : ""}`);
    if (m) parts.push(`${m} minute${m !== 1 ? "s" : ""}`);
    if (s && !h) parts.push(`${s} second${s !== 1 ? "s" : ""}`);
    return parts.join(" and ") || "0 seconds";
  }
  async function getJSON(url, ms = 6000) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), ms);
    try {
      const r = await fetch(url, { signal: ctl.signal });
      return { status: r.status, data: await r.json() };
    } finally {
      clearTimeout(t);
    }
  }

  // reply helpers: a skill returns a string, {text, link}, Ask or Confirm
  const ask = (slot, prompt) => ({ ask: slot, text: prompt });
  const confirm = (prompt, onYes, onNo = "Okay, cancelled.") => ({ confirm: true, text: prompt, onYes, onNo });
  const withLink = (text, url, label) => ({ text, link: { url, label } });

  // ---------------------------------------------------------------------
  // scheduler: one list of jobs, each with its own setTimeout

  const jobs = [];
  let jobId = 0;
  function addJob(dueMs, kind, label, fire) {
    const job = { id: ++jobId, kind, label, due: new Date(dueMs) };
    job.handle = setTimeout(() => {
      jobs.splice(jobs.indexOf(job), 1);
      fire(job);
      ui.renderJobs();
    }, Math.max(0, dueMs - Date.now()));
    jobs.push(job);
    jobs.sort((a, b) => a.due - b.due);
    ui.renderJobs();
  }
  function cancelJobs(kind) {
    const gone = jobs.filter((j) => !kind || j.kind === kind);
    for (const j of gone) { clearTimeout(j.handle); jobs.splice(jobs.indexOf(j), 1); }
    ui.renderJobs();
    return gone.length;
  }
  function listJobs() {
    if (!jobs.length) return "You don't have any reminders or alarms.";
    return "You have " + jobs.map((j) => `${j.kind} '${j.label}' at ${sayTime(j.due)}`).join("; ") + ".";
  }

  // ---------------------------------------------------------------------
  // skills

  const H = {
    greeting() {
      const h = new Date().getHours();
      return `Good ${h < 12 ? "morning" : h < 17 ? "afternoon" : "evening"}! What can I do for you?`;
    },
    goodbye: () => "Bye! Talk to you later.",
    help: () => "I can tell you the time, date and weather, look things up on Wikipedia, set reminders, " +
      "timers and alarms, do quick maths, open websites, play music on YouTube, and tell you a joke if you need one. " +
      "The desktop version can also read the news, change the volume, take screenshots and send email.",
    about: () => "I'm ARIA, a small open-source voice assistant. This is the web demo: the same intent model as " +
      "the Python app, running entirely in your browser.",
    time: () => `It's ${sayTime(new Date())}.`,
    date: () => `Today is ${new Date().toLocaleDateString("en-GB", { weekday: "long", day: "2-digit", month: "long", year: "numeric" })}.`,

    async weather(s) {
      const city = s.city || DEFAULT_CITY;
      const say = (name, temp, feels, desc, hum) => {
        let msg = `In ${name} it's ${temp} degrees with ${desc}`;
        if (Math.abs(feels - temp) >= 2) msg += `, feels like ${feels}`;
        return msg + `. Humidity is ${hum} percent.`;
      };
      let place = null;
      try {
        const geo = await getJSON("https://geocoding-api.open-meteo.com/v1/search?count=1&name=" + encodeURIComponent(city));
        place = geo.data.results && geo.data.results[0];
        if (!place) return `I couldn't find weather for ${city}.`;
        const w = await getJSON(`https://api.open-meteo.com/v1/forecast?latitude=${place.latitude}&longitude=${place.longitude}` +
          "&current=temperature_2m,apparent_temperature,relative_humidity_2m,weather_code");
        const c = w.data.current;
        if (!c) throw new Error(w.data.reason || "no current weather");
        return say(place.name, Math.round(c.temperature_2m), Math.round(c.apparent_temperature),
          WMO[c.weather_code] || "mixed weather", c.relative_humidity_2m);
      } catch (e) {
        // Open-Meteo rate-limits per IP, so fall back to wttr.in
        try {
          const q = place ? `${place.latitude},${place.longitude}` : city;
          const w = await getJSON(`https://wttr.in/${encodeURIComponent(q)}?format=j1`, 8000);
          const c = w.data.current_condition[0];
          const desc = c.weatherDesc[0].value.trim().toLowerCase();
          return say(place ? place.name : city, +c.temp_C, +c.FeelsLikeC, desc, c.humidity);
        } catch (e2) {
          return "I couldn't reach the weather service.";
        }
      }
    },

    news: () => "Headlines need a NewsAPI key, and NewsAPI blocks requests from web pages, so news only works in the desktop app.",

    async definition(s) {
      const topic = s.topic;
      if (!topic) return ask("topic", "What should I look up?");
      const summary = (t) => getJSON("https://en.wikipedia.org/api/rest_v1/page/summary/" + encodeURIComponent(t.replace(/ /g, "_")));
      try {
        let r = await summary(topic);
        if (r.status === 404) {
          const s2 = await getJSON("https://en.wikipedia.org/w/api.php?action=opensearch&limit=1&format=json&origin=*&search=" + encodeURIComponent(topic));
          if (!s2.data[1] || !s2.data[1].length) return `I couldn't find anything on Wikipedia about ${topic}.`;
          r = await summary(s2.data[1][0]);
        }
        const d = r.data;
        if (d.type === "disambiguation") return `'${topic}' could mean a few different things. Can you be more specific?`;
        const ex = (d.extract || "").trim();
        if (!ex) return `I couldn't find a summary for ${topic}.`;
        const text = ex.split(". ").slice(0, 2).join(". ").replace(/\.$/, "") + ".";
        const url = d.content_urls && d.content_urls.desktop && d.content_urls.desktop.page;
        return url ? withLink(text, url, "Wikipedia") : text;
      } catch (e) {
        return "Wikipedia isn't responding right now.";
      }
    },

    async fun_fact() {
      try {
        const r = await getJSON("https://uselessfacts.jsph.pl/api/v2/facts/random?language=en", 4000);
        if (r.data && r.data.text) return r.data.text.trim();
      } catch (e) { /* fall through */ }
      return pick(OFFLINE_FACTS);
    },
    joke: () => { const [a, b] = pick(JOKES); return `${a} ... ${b}`; },
    motivation: () => pick(QUOTES),

    calculator(s) {
      try {
        return `That's ${calc.formatNumber(calc.evaluate(s.expression || ""))}.`;
      } catch (e) {
        return "Sorry, I couldn't work that one out. Try something like 'what is 12 times 7'.";
      }
    },

    reminder(s) {
      if (!s.message) return ask("message", "What should I remind you about?");
      if (!s.seconds && !s.at) return ask("when", "When? For example 'in 20 minutes' or 'at 6 pm'.");
      const msg = s.message;
      const fire = () => ui.aria(`Reminder: ${msg}.`, { alert: true });
      if (s.seconds) {
        addJob(Date.now() + s.seconds * 1000, "reminder", msg, fire);
        return `Okay, I'll remind you to ${msg} in ${sayDuration(s.seconds)}.`;
      }
      addJob(s.at.getTime(), "reminder", msg, fire);
      return `Okay, I'll remind you to ${msg} at ${sayTime(s.at)}.`;
    },
    timer(s) {
      if (!s.seconds) return ask("seconds", "For how long?");
      addJob(Date.now() + s.seconds * 1000, "timer", sayDuration(s.seconds),
        (job) => ui.aria(`Your ${job.label} timer is done.`, { alert: true }));
      return `Timer set for ${sayDuration(s.seconds)}.`;
    },
    alarm(s) {
      if (!s.at) return ask("at", "What time should I set the alarm for?");
      addJob(s.at.getTime(), "alarm", sayTime(s.at), (job) => ui.aria(`It's ${job.label}. This is your alarm!`, { alert: true }));
      const day = s.at.toDateString() !== new Date().toDateString() ? "tomorrow" : "today";
      return `Alarm set for ${sayTime(s.at)} ${day}.`;
    },
    list_reminders: () => listJobs(),

    open_website(s) {
      if (!s.site) return ask("site", "Which website?");
      const site = s.site.toLowerCase().replace(/^www\./, "");
      const url = SITES[site] || (site.includes(".") ? "https://" + site : "https://duckduckgo.com/?q=!" + encodeURIComponent(site));
      return withLink(`Opening ${site}.`, url, site);
    },
    web_search(s) {
      if (!s.query) return ask("query", "What should I search for?");
      return withLink(`Here's what I found for ${s.query}.`, "https://www.google.com/search?q=" + encodeURIComponent(s.query), "Google results");
    },
    play_music(s) {
      const song = s.song || "lofi music";
      return withLink(`Playing ${song} on YouTube.`, "https://www.youtube.com/results?search_query=" + encodeURIComponent(song), "YouTube");
    },
    volume(s) {
      if (!s.direction) return ask("direction", "Up, down or mute?");
      const word = { up: "turn the volume up", down: "turn the volume down", mute: "mute the sound" }[s.direction];
      return `I understood that you want me to ${word}, but a web page can't change your system volume. The desktop app does this with pactl, AppleScript or pycaw.`;
    },
    screenshot: () => "Browsers don't let a page grab your screen without asking, so screenshots only work in the desktop app.",
    send_email: () => "Sending email needs your Gmail app password, which I'm not going to ask for on a public web page. The desktop app does this.",
  };

  // ---------------------------------------------------------------------
  // dialogue manager

  const state = { pending: null, confirm: null, model: null };

  async function handle(text) {
    text = (text || "").trim();
    if (!text) return;
    ui.user(text);

    if (state.confirm) {
      const c = state.confirm;
      state.confirm = null;
      if (YES.test(text)) return reply(await c.onYes(), null);
      if (NO.test(text)) return reply(c.onNo, null);
    }
    if (CANCEL.test(text) && text.split(/\s+/).length <= 3) {
      if (state.pending) { state.pending = null; return reply("Okay, never mind.", null); }
      if (NEVERMIND.test(text)) return reply("Okay.", null);
    }
    if (state.pending) return fillPending(text);

    if (LIST_JOBS.test(text)) return reply(listJobs(), null);
    const m = CANCEL_JOBS.exec(text);
    if (m) {
      const kind = m[3].replace(/s$/, "");
      const n = cancelJobs(kind);
      return reply(n ? `Cancelled ${n} ${kind}${n !== 1 ? "s" : ""}.` : `You don't have any ${kind}s set.`, null);
    }

    const t0 = performance.now();
    const p = state.model.predictOne(text);
    const slots = p.intent === "oos" ? {} : extract(p.intent, text);
    const info = { ...p, slots, ms: performance.now() - t0 };
    if (p.intent === "oos") {
      const url = "https://www.google.com/search?q=" + encodeURIComponent(text);
      state.confirm = confirm("I can't help with that one myself. Want me to search the web for it?",
        () => withLink("Here's a web search for it.", url, "Google results"), "No problem.");
      return reply(state.confirm.text, info);
    }
    return run(p.intent, slots, info);
  }

  async function run(intent, slots, info) {
    const fn = H[intent];
    if (!fn) return reply("I know what you mean but I can't do that yet.", info);
    ui.thinking(true);
    let r;
    try { r = await fn(slots); } finally { ui.thinking(false); }
    if (r && r.ask) state.pending = { intent, slots, waiting: r.ask, retries: 0 };
    if (r && r.confirm) state.confirm = r;
    return reply(r, info);
  }

  function retry(p, text, prompt) {
    if (p.retries >= 1) { ui.popUser(); return handle(text); }
    p.retries += 1;
    state.pending = p;
    return reply(prompt, null);
  }

  function fillPending(text) {
    const p = state.pending;
    state.pending = null;
    const slot = p.waiting;
    const digitFirst = /^\d/.test(text);
    if (slot === "seconds" || slot === "when") {
      const secs = durationSeconds(text);
      const at = secs ? null : clockTime(digitFirst ? "at " + text : text);
      if (secs) p.slots.seconds = secs;
      else if (at) p.slots.at = at;
      else return retry(p, text, "Sorry, I didn't catch a time. Something like 'in 10 minutes'?");
    } else if (slot === "at") {
      const at = clockTime(digitFirst ? "at " + text : text);
      if (!at) return retry(p, text, "I didn't get the time. Try '7:30 am'.");
      p.slots.at = at;
    } else if (slot === "to") {
      const addr = emailAddress(text.replace(/ at /g, "@").replace(/ dot /g, "."));
      if (!addr) return retry(p, text, "That doesn't look like an email address.");
      p.slots.to = addr;
    } else if (slot === "direction") {
      const d = volumeDirection(text);
      if (!d) return retry(p, text, "Up, down or mute?");
      p.slots.direction = d;
    } else if (slot === "site") {
      p.slots.site = website("open " + text) || text;
    } else {
      p.slots[slot] = text.replace(/^[ .?]+|[ .?]+$/g, "");
    }
    return run(p.intent, p.slots, { filled: slot, intent: p.intent, slots: p.slots });
  }

  function reply(r, info) {
    const obj = typeof r === "string" ? { text: r } : r;
    ui.aria(obj.text, { link: obj.link });
    if (info) ui.debug(info);
  }

  // ---------------------------------------------------------------------
  // UI

  const $ = (s) => document.querySelector(s);
  const log = $("#log");
  const input = $("#input");
  let speakOn = true;

  const ui = {
    user(text) { ui.bubble("you", text); },
    popUser() { const all = log.querySelectorAll(".msg.you"); if (all.length) all[all.length - 1].remove(); },
    aria(text, opts = {}) {
      const el = ui.bubble("aria", text, opts.alert);
      if (opts.link) {
        const a = document.createElement("a");
        a.href = opts.link.url; a.target = "_blank"; a.rel = "noopener";
        a.className = "open-link"; a.textContent = `Open ${opts.link.label} ↗`;
        el.appendChild(a);
      }
      speak(text.replace(/ \.\.\. /g, ". "));
    },
    bubble(who, text, alert) {
      const el = document.createElement("div");
      el.className = `msg ${who}${alert ? " alert" : ""}`;
      const p = document.createElement("p");
      p.textContent = text;
      el.appendChild(p);
      log.appendChild(el);
      log.scrollTop = log.scrollHeight;
      return el;
    },
    thinking(on) { $("#status").textContent = on ? "looking that up…" : ""; },
    debug(info) {
      const box = $("#debug");
      box.innerHTML = "";
      const row = (k, v) => {
        const d = document.createElement("div"); d.className = "kv";
        const a = document.createElement("span"); a.textContent = k;
        const b = document.createElement("code"); b.textContent = v;
        d.append(a, b); box.appendChild(d);
      };
      if (info.filled) {
        row("filled slot", info.filled);
        row("intent", info.intent);
      } else {
        row("intent", info.intent === "oos" ? "oos (rejected)" : info.intent);
        row("confidence", info.confidence.toFixed(3));
        row("time", info.ms.toFixed(1) + " ms");
        const bars = document.createElement("div"); bars.className = "bars";
        for (const [name, pr] of info.top) {
          const b = document.createElement("div"); b.className = "bar";
          b.innerHTML = `<span></span><i></i><em></em>`;
          b.children[0].textContent = name;
          b.children[1].style.width = (pr * 100).toFixed(1) + "%";
          b.children[2].textContent = (pr * 100).toFixed(1) + "%";
          bars.appendChild(b);
        }
        box.appendChild(bars);
      }
      const shown = {};
      for (const [k, v] of Object.entries(info.slots || {})) shown[k] = v instanceof Date ? v.toLocaleString() : v;
      row("slots", Object.keys(shown).length ? JSON.stringify(shown) : "none");
    },
    renderJobs() {
      const ul = $("#jobs");
      ul.innerHTML = "";
      for (const j of jobs) {
        const li = document.createElement("li");
        li.textContent = `${j.kind}: ${j.label} · ${sayTime(j.due)}`;
        ul.appendChild(li);
      }
      $("#jobs-wrap").hidden = !jobs.length;
    },
  };

  function speak(text) {
    if (!speakOn || !("speechSynthesis" in window)) return;
    const u = new SpeechSynthesisUtterance(text);
    u.lang = "en-IN";
    u.rate = 1.05;
    speechSynthesis.speak(u);
  }

  // voice input through the Web Speech API (Chrome, Edge, Safari)
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  const mic = $("#mic");
  if (SR) {
    const rec = new SR();
    rec.lang = "en-IN";
    rec.interimResults = true;
    let listening = false;
    rec.onresult = (e) => {
      const r = e.results[e.results.length - 1];
      input.value = r[0].transcript;
      if (r.isFinal) { const t = input.value; input.value = ""; handle(t); }
    };
    rec.onend = () => { listening = false; mic.classList.remove("on"); };
    rec.onerror = (e) => {
      if (e.error === "not-allowed") ui.aria("I need microphone permission for voice. You can still type.");
    };
    mic.addEventListener("click", () => {
      if (listening) { rec.stop(); return; }
      speechSynthesis && speechSynthesis.cancel();
      listening = true; mic.classList.add("on"); rec.start();
    });
  } else {
    mic.hidden = true;
    $("#voice-note").textContent = "Voice input needs Chrome, Edge or Safari. Typing works everywhere.";
  }

  $("#speak").addEventListener("click", (e) => {
    speakOn = !speakOn;
    e.currentTarget.setAttribute("aria-pressed", String(speakOn));
    e.currentTarget.textContent = speakOn ? "Sound on" : "Sound off";
    if (!speakOn && "speechSynthesis" in window) speechSynthesis.cancel();
  });

  $("#form").addEventListener("submit", (e) => {
    e.preventDefault();
    if (!state.model) return;
    const t = input.value;
    input.value = "";
    handle(t);
  });
  for (const chip of document.querySelectorAll(".chips button")) {
    chip.addEventListener("click", () => state.model && handle(chip.textContent));
  }

  (async function init() {
    try {
      const t0 = performance.now();
      const r = await fetch(VERSION ? `model.json?v=${VERSION}` : "model.json");
      state.model = new IntentModel(await r.json());
      $("#model-info").textContent = `Model loaded in ${Math.round(performance.now() - t0)} ms: ` +
        `${state.model.blocks.reduce((a, b) => a + b.terms.length, 0).toLocaleString()} features, ` +
        `${state.model.classes.length} classes, threshold ${state.model.threshold}.`;
      input.disabled = false;
      if (window.matchMedia("(pointer: fine)").matches) input.focus();
      const was = speakOn; speakOn = false;
      ui.aria("Hi, I'm ARIA. Ask me something, or try one of the examples. I'll tell you when a request is outside what I can do.");
      speakOn = was;
    } catch (e) {
      $("#model-info").textContent = "Couldn't load the model. Try reloading the page.";
    }
  })();
})();
