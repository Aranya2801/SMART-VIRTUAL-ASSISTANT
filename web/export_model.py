"""Export the trained intent model so the web demo can run it in the browser.

    python -m aria.train
    python web/export_model.py            # writes web/model.json

The browser side (web/nlu.js) rebuilds the same features: word 1-2 grams and
char_wb 2-5 grams, sublinear tf * idf, each block L2-normalised, then the
logistic regression scores and a softmax. Weights are stored as int8 with
one scale per class. The file is about 2 MB (350 KB gzipped) and agrees with
the Python model on ~99.8% of the CLINC150 test set (--check prints the number).
"""

from __future__ import annotations

import argparse
import base64
import json
import sys
from pathlib import Path

import joblib
import numpy as np

ROOT = Path(__file__).resolve().parent.parent


def vectorizer_block(vec) -> dict:
    terms = [None] * len(vec.vocabulary_)
    for term, idx in vec.vocabulary_.items():
        terms[idx] = term
    return {
        "analyzer": vec.analyzer,
        "ngram_range": list(vec.ngram_range),
        "terms": terms,
        "idf": [round(float(x), 4) for x in vec.idf_],
    }


def quantize(coef: np.ndarray):
    scales = np.abs(coef).max(axis=1) / 127.0
    scales[scales == 0] = 1.0
    q = np.clip(np.round(coef / scales[:, None]), -127, 127).astype(np.int8)
    # feature-major so the browser can add a feature's 24 weights in one go
    return q.T.copy(), scales


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", default=str(ROOT / "models" / "intent_clf.joblib"))
    ap.add_argument("--out", default=str(ROOT / "web" / "model.json"))
    ap.add_argument("--check", action="store_true", help="compare against the Python model on CLINC test")
    args = ap.parse_args(argv)

    obj = joblib.load(args.model)
    pipe = obj["pipeline"]
    features = pipe.named_steps["features"]
    clf = pipe.named_steps["clf"]
    if not hasattr(clf, "coef_"):
        sys.exit("only the logreg model can be exported (train without --kind svm)")

    blocks = [vectorizer_block(v) for _, v in features.transformer_list]
    q, scales = quantize(clf.coef_)
    out = {
        "classes": [str(c) for c in clf.classes_],
        "threshold": obj["threshold"],
        "intercept": [round(float(x), 5) for x in clf.intercept_],
        "scales": [float(x) for x in scales],
        "blocks": blocks,
        "weights": base64.b64encode(q.tobytes()).decode("ascii"),
    }
    Path(args.out).write_text(json.dumps(out, separators=(",", ":")), encoding="utf-8")
    print(f"wrote {args.out} ({Path(args.out).stat().st_size / 1e6:.2f} MB, "
          f"{q.shape[0]} features, {q.shape[1]} classes)")

    if args.check:
        sys.path.insert(0, str(ROOT))
        from aria.data import build_split, load_clinc, unsupported_split
        clinc = load_clinc()
        seen, _ = unsupported_split(clinc)
        texts, _, _ = build_split(clinc, "test", seen)
        X = features.transform(texts)
        oos = out["classes"].index("oos")
        thr = obj["threshold"]

        def labels(z):
            z = z - z.max(axis=1, keepdims=True)
            p = np.exp(z)
            p /= p.sum(axis=1, keepdims=True)
            return np.where(p.max(axis=1) < thr, oos, p.argmax(axis=1))

        ref = labels(X @ clf.coef_.T + clf.intercept_)
        approx = labels(X @ (q.astype(np.float64) * scales) + clf.intercept_)
        print(f"agreement with the full model on {len(texts)} test utterances: "
              f"{(ref == approx).mean():.4f}")


if __name__ == "__main__":
    main()
