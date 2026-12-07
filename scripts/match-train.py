# Maç modeli eğitimi (models/match-model.json). Girdi: data/{P,N}_<ad>.scores.json — her biri 3 dk sesin
# YAMNet parça olasılıkları (0,96 sn adım). P_ maç, N_ maç değil. Kullanım: EXPORT=models/match-model.json python match-train.py
import sys, json, glob, os, numpy as np
WIN = int(os.environ.get('WIN', 10)); L2 = float(os.environ.get('L2', 1.0))
GROUP = {'P_xmac_tr': 'P_sp2', 'P_bk4': 'P_xbasket_tr'}
X, y, g = [], [], []
for f in sorted(glob.glob('data/*.scores.json')):
    name = os.path.basename(f)[:-12]; s = np.array(json.load(open(f)))
    for i in range(0, len(s) - WIN + 1, WIN):
        X.append(np.log(np.clip(s[i:i + WIN].mean(0), 1e-4, 1))); y.append(name.startswith('P_')); g.append(GROUP.get(name, name))
X, y, g = np.array(X), np.array(y, float), np.array(g)
def fit(X, y):
    mu, sd = X.mean(0), X.std(0) + 1e-3; Z = (X - mu) / sd
    w = np.zeros(Z.shape[1]); b = 0.0
    # class balance weights
    cw = np.where(y > 0, 0.5 / y.mean(), 0.5 / (1 - y.mean()))
    for _ in range(300):  # Newton-ish via gradient descent with fixed step
        p = 1 / (1 + np.exp(-(Z @ w + b)))
        gw = Z.T @ (cw * (p - y)) / len(y) + L2 * w / len(y); gb = np.mean(cw * (p - y))
        w -= 0.5 * gw; b -= 0.5 * gb
    return mu, sd, w, b
def pred(m, X):
    mu, sd, w, b = m; return 1 / (1 + np.exp(-(((X - mu) / sd) @ w + b)))
res = {}
for grp in np.unique(g):
    tr = g != grp; m = fit(X[tr], y[tr]); p = pred(m, X[~tr]); res[grp] = (y[~tr][0], p)
wins_ok = sum(((p > 0.5) == (lab > 0)).sum() for lab, p in res.values()); n = sum(len(p) for _, p in res.values())
print(f'WIN={WIN} L2={L2} windows acc {wins_ok}/{n}')
for grp, (lab, p) in sorted(res.items()):
    flag = '' if (np.median(p) > 0.5) == (lab > 0) else '  <-- WRONG'
    print(f'{grp:14s} lab={int(lab)} median={np.median(p):.2f} min={p.min():.2f} max={p.max():.2f} wrongWins={int(((p > 0.5) != (lab > 0)).sum())}/{len(p)}{flag}')
if len(sys.argv) > 1:
    mu, sd, w, b = fit(X, y)
    names = [l.split(',', 2)[2].strip().strip('"') for l in open('dl/yamnet_class_map.csv', encoding='utf-8').read().splitlines()[1:]]
    ws = w / sd; top = np.argsort(-np.abs(ws))[:25]
    print([(names[i], round(float(ws[i]), 2)) for i in top])
if os.environ.get('SIM'):
    def sim(p, init, step):
        st, h, sw = init, [], []
        for i in range(0, len(p), step):
            h = (h + [p[i]])[-5:]
            c = sum(v <= 0.3 for v in h) if st else sum(v >= 0.8 for v in h)
            if c >= 4: st = not st; h = []; sw.append(i)
        return st, sw
    for step in (1, 3):
        bad = []
        for grp, (lab, p) in sorted(res.items()):
            st, sw = sim(list(p), False, step)
            if lab > 0 and not st or lab == 0 and sw: bad.append((grp, st, sw))
            if lab > 0: print(f'  step{step} {grp}: on after windows {sw}')
        print('step', step, 'problems:', bad)
if os.environ.get('SHOW'):
    for grp in os.environ['SHOW'].split(','):
        print(grp, ' '.join(f'{v:.2f}' for v in res[grp][1]))
if os.environ.get('EXPORT'):
    mu, sd, w, b = fit(X, y)
    vids = sorted(set(g)); npos = len({v for v in vids if v.startswith('P_')})
    out = {'format': 'sungate-match-lr-1', 'feature': 'log(clip(mean YAMNet scores over ~10 s, 1e-4, 1))',
           'trainedOn': f'{npos} match videos, {len(vids) - npos} non-match videos, {len(y)} windows of 10 s',
           'b': round(float(b), 6), 'mu': [round(float(v), 5) for v in mu], 'sd': [round(float(v), 5) for v in sd], 'w': [round(float(v), 6) for v in w]}
    json.dump(out, open(os.environ['EXPORT'], 'w'), separators=(',', ':'))
    print('exported', os.environ['EXPORT'])
