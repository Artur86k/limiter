# Record the room through the webcam's USB mic and look for breakups.
import sys, numpy as np, sounddevice as sd, soundfile as sf
from scipy import signal
name, secs = sys.argv[1], float(sys.argv[2])
DEV, FS = 22, 48000                      # 'Микрофон (USB Audio Device)', WASAPI
x = sd.rec(int(secs * FS), samplerate=FS, channels=1, device=DEV, dtype='float32'); sd.wait(); x = x[:, 0]
import os; out = os.path.join(os.path.dirname(os.path.abspath(__file__)), f'{name}.wav'); sf.write(out, x, FS)
# 5 ms frame energy; a breakup = energy collapsing >20 dB for 5-60 ms inside sound
f = 240; n = len(x) // f
e = 10 * np.log10(np.mean(x[:n*f].reshape(n, f) ** 2, axis=1) + 1e-12)
active = e > np.percentile(e, 60)
gaps = 0
for i in range(2, n - 13):
    if active[i-1] and e[i] < e[i-1] - 20:
        j = i
        while j < n and e[j] < e[i-1] - 20 and j - i < 13: j += 1
        if j - i < 13 and j < n and e[j] > e[i-1] - 10: gaps += 1
# clicks: high-pass >8 kHz transients far above their surroundings
hp = signal.sosfilt(signal.butter(4, 8000, 'hp', fs=FS, output='sos'), x)
env = np.abs(hp); med = signal.medfilt(env[::48], 101).repeat(48)[:len(env)] + 1e-6
clicks = int(np.sum((env[:len(med)] / med > 30)[::48]))
print(f'{name}: {secs:.0f} s, peak {20*np.log10(np.max(np.abs(x))+1e-12):.1f} dBFS, '
      f'loud frames {active.mean()*100:.0f}%, energy dropouts {gaps}, HF click flags {clicks}  -> {out}')
import matplotlib; matplotlib.use('Agg'); import matplotlib.pyplot as plt
fr, t, S = signal.spectrogram(x, FS, nperseg=1024, noverlap=768)
plt.figure(figsize=(14, 4)); plt.pcolormesh(t, fr / 1000, 10*np.log10(S + 1e-14), shading='auto', vmin=-130, vmax=-50)
plt.ylim(0, 16); plt.ylabel('kHz'); plt.xlabel('s'); plt.title(name); plt.tight_layout()
plt.savefig(out.replace('.wav', '.png'), dpi=80)
