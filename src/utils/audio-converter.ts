/**
 * Audio format conversion utilities for LiveKit <-> Genesys
 * Clean G.711 μ-law ↔ PCM16 conversions + resampling helpers
 */

class AudioConverter {
  /* ============================================================
     PCMU (μ-law) → PCM16 (Int16)
     Reference-exact implementation
     ============================================================ */
  static convertPcmuToPcm16(pcmu: Uint8Array): Int16Array {
    const out = new Int16Array(pcmu.length);

    for (let i = 0; i < pcmu.length; ++i) {
      const ulaw = pcmu[i];
      const u = ~ulaw & 0xff;
      const sign = (u & 0x80) ? -1 : 1;
      const exponent = (u >> 4) & 0x07;
      const mantissa = u & 0x0f;

      let magnitude = ((mantissa << 3) + 0x84) << exponent;
      magnitude = magnitude - 0x84;

      let sample = sign * magnitude;

      // ✅ Clamp to int16
      if (sample > 32767) sample = 32767;
      if (sample < -32768) sample = -32768;

      out[i] = sample;
    }

    return out;
  }

  /* ============================================================
     PCM16 → PCMU (μ-law)
     Reference-exact implementation
     ============================================================ */
  static convertPcm16ToPcmu(pcm16: Int16Array): Uint8Array {
    const out = new Uint8Array(pcm16.length);

    for (let i = 0; i < pcm16.length; ++i) {
      out[i] = this.linearToMuLaw(pcm16[i]);
    }

    return out;
  }

  private static linearToMuLaw(sample: number): number {
    const BIAS = 0x84;

    let sign = (sample >> 8) & 0x80;
    if (sign) sample = -sample;

    if (sample > 32767) sample = 32767;

    sample += BIAS;

    let exponent = 7;
    for (
      let expMask = 0x4000;
      (sample & expMask) === 0 && exponent > 0;
      expMask >>= 1
    ) {
      exponent--;
    }

    const mantissa = (sample >> (exponent + 3)) & 0x0f;
    const mu = ~(sign | (exponent << 4) | mantissa);

    return mu & 0xff;
  }

  /* ============================================================
     RESAMPLERS (Downsample)
     ============================================================ */

  // 48k → 8k  (÷6)
  static resample48kTo8k(input: Int16Array): Int16Array {
    const ratio = 6;
    const outLen = Math.floor(input.length / ratio);
    const out = new Int16Array(outLen);
    for (let i = 0; i < outLen; i++) out[i] = input[i * ratio];
    return out;
  }

  // 24k → 8k  (÷3)
  static resample24kTo8k(input: Int16Array): Int16Array {
    const ratio = 3;
    const outLen = Math.floor(input.length / ratio);
    const out = new Int16Array(outLen);
    for (let i = 0; i < outLen; i++) out[i] = input[i * ratio];
    return out;
  }

  // 16k → 8k  (÷2)
  static resample16kTo8k(input: Int16Array): Int16Array {
    const ratio = 2;
    const outLen = Math.floor(input.length / ratio);
    const out = new Int16Array(outLen);
    for (let i = 0; i < outLen; i++) out[i] = input[i * ratio];
    return out;
  }

  /* ============================================================
     RESAMPLERS (Upsample)
     ============================================================ */

  // 8k → 16k (×2)  – duplicate samples
  static resample8kTo16k(input: Int16Array): Int16Array {
    if (input.length === 0) return new Int16Array(0);

    const out = new Int16Array(input.length * 2);
    let o = 0;

    for (let i = 0; i < input.length - 1; i++) {
      const s1 = input[i];
      const s2 = input[i + 1];

      out[o++] = s1;                 // original sample
      out[o++] = (s1 + s2) >> 1;     // interpolated between s1 and s2
    }

    // Last sample: just duplicate
    const last = input[input.length - 1];
    out[o++] = last;
    out[o++] = last;

    return out;
  }

  /* ============================================================
     BUFFER UTILITIES
     ============================================================ */

  static concatInt16(a: Int16Array, b: Int16Array): Int16Array {
    const out = new Int16Array(a.length + b.length);
    out.set(a, 0);
    out.set(b, a.length);
    return out;
  }

  static splitIntoFrames(
    buffer: Int16Array,
    frameSize: number
  ): { frames: Int16Array[]; remainder: Int16Array } {
    const frames: Int16Array[] = [];
    let offset = 0;

    while (buffer.length - offset >= frameSize) {
      frames.push(buffer.slice(offset, offset + frameSize));
      offset += frameSize;
    }

    return {
      frames,
      remainder: buffer.slice(offset),
    };
  }

  /* ============================================================
     OPTIONAL AUDIO CLEANUP (SAFE)
     ============================================================ */

  static applyNoiseGate(input: Int16Array, threshold = 500): Int16Array {
    const out = new Int16Array(input.length);
    for (let i = 0; i < input.length; i++) {
      out[i] = Math.abs(input[i]) < threshold ? 0 : input[i];
    }
    return out;
  }

  static applySoftLimiter(input: Int16Array, limit = 28000): Int16Array {
    const out = new Int16Array(input.length);
    for (let i = 0; i < input.length; i++) {
      let v = input[i];
      if (v > limit) v = limit;
      if (v < -limit) v = -limit;
      out[i] = v;
    }
    return out;
  }
}

export default AudioConverter;
