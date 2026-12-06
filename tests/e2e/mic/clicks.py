# Count short broadband ticks above the voice band (the voice stream stops at ~12 kHz,
# so energy at 12.5-16 kHz lasting a few ms during speech is a discontinuity, not voice).
import sys, numpy as np, soundfile as sf
from scipy import signal
for f in sys.argv[1:]:
    x, fs = sf.read(f)
    hp = signal.sosfiltfilt(signal.butter(6, [12500, 16000], 'bp', fs=fs, output='sos'), x)
    fr = int(0.002 * fs); n = len(hp) // fr
    e = 10*np.log10(np.mean(hp[:n*fr].reshape(n, fr)**2, axis=1) + 1e-15)
    med = signal.medfilt(e, 51)
    lo = signal.sosfiltfilt(signal.butter(4, [200, 4000], 'bp', fs=fs, output='sos'), x)
    sp = 10*np.log10(np.mean(lo[:n*fr].reshape(n, fr)**2, axis=1) + 1e-15)
    speech = sp > np.percentile(sp, 55)
    tick = (e - med > 12) & (np.roll(e, 1) - med < 6) & (np.roll(e, -2) - med < 8)
    t = np.nonzero(tick)[0] * fr / fs
    print(f"{f.split('/')[-1]}: {len(x)/fs:.0f} s, ticks {tick.sum()} (in speech {np.sum(tick & speech)}, per 10 s of speech {10*np.sum(tick & speech)/(speech.sum()*0.002):.1f}); times {np.round(t[:25],2).tolist()}")
