/**
 * Audio format conversion utilities for AudioConnector
 * Handles conversion between PCMU (µ-law) and PCM16 formats
 */

class AudioConverter {
  private static ulawToLinearTable: Int16Array | null = null;
  private static linearToUlawTable: Uint8Array | null = null;

  /**
   * Initialize lookup tables for efficient conversion
   */
  static initializeLookupTables(): void {
    if (this.ulawToLinearTable && this.linearToUlawTable) {
      return; // Already initialized
    }

    // Initialize µ-law to linear conversion table
    this.ulawToLinearTable = new Int16Array(256);
    for (let i = 0; i < 256; i++) {
      this.ulawToLinearTable[i] = this.ulawToLinear(i);
    }

    // Initialize linear to µ-law conversion table
    this.linearToUlawTable = new Uint8Array(65536);
    for (let i = 0; i < 65536; i++) {
      const sample = i - 32768; // Convert to signed 16-bit
      this.linearToUlawTable[i] = this.linearToUlaw(sample);
    }
  }

  /**
   * Convert a single µ-law sample to linear PCM
   */
  private static ulawToLinear(ulawSample: number): number {
    ulawSample = ~ulawSample;
    const sign = ulawSample & 0x80;
    const exponent = (ulawSample >> 4) & 0x07;
    const mantissa = ulawSample & 0x0F;

    let sample = mantissa << (exponent + 3);
    if (exponent !== 0) {
      sample += (1 << (exponent + 2));
    }

    return sign ? -sample : sample;
  }

  /**
   * Convert a single linear PCM sample to µ-law
   */
  private static linearToUlaw(linearSample: number): number {
    const sign = linearSample < 0 ? 0x80 : 0x00;
    let sample = Math.abs(linearSample);

    // Clip to maximum value
    if (sample > 32635) sample = 32635;

    // Add bias
    sample += 33;

    // Find exponent
    let exponent = 0;
    let temp = sample >> 6;
    while (temp !== 0 && exponent < 7) {
      temp >>= 1;
      exponent++;
    }

    // Find mantissa
    const mantissa = (sample >> (exponent + 3)) & 0x0F;

    // Combine and invert
    return ~(sign | (exponent << 4) | mantissa) & 0xFF;
  }

  /**
   * Convert PCMU (µ-law) buffer to PCM16 (linear) buffer
   */
  static convertPcmuToPcm16(pcmuBuffer: Uint8Array): Uint8Array {
    if (!this.ulawToLinearTable) {
      this.initializeLookupTables();
    }

    const pcm16Buffer = new ArrayBuffer(pcmuBuffer.length * 2);
    const pcm16View = new Int16Array(pcm16Buffer);

    for (let i = 0; i < pcmuBuffer.length; i++) {
      pcm16View[i] = this.ulawToLinearTable![pcmuBuffer[i]];
    }

    return new Uint8Array(pcm16Buffer);
  }

  /**
   * Convert PCM16 (linear) buffer to PCMU (µ-law) buffer
   */
  // static convertPcm16ToPcmu(pcm16Buffer: Uint8Array): Uint8Array {
  //   if (!this.linearToUlawTable) {
  //     this.initializeLookupTables();
  //   }

  //   const pcm16View = new Int16Array(pcm16Buffer.buffer);
  //   const pcmuBuffer = new Uint8Array(pcm16View.length);

  //   for (let i = 0; i < pcm16View.length; i++) {
  //     const unsignedSample = pcm16View[i] + 32768; // Convert to unsigned
  //     pcmuBuffer[i] = this.linearToUlawTable![unsignedSample];
  //   }

  //   return pcmuBuffer;
  // }

  static convertPcm16ToPcmu(pcm16: Int16Array): Uint8Array {
  const out = new Uint8Array(pcm16.length);

  for (let i = 0; i < pcm16.length; i++) {
    out[i] = this.linearToMuLawSample(pcm16[i]);
  }

  return out;
}

static linearToMuLawSample(sample: number): number {
  const BIAS = 0x84;
  let sign = (sample >> 8) & 0x80;
  if (sign) sample = -sample;
  if (sample > 32767) sample = 32767;
  sample += BIAS;

  let exponent = 7;
  for (let expMask = 0x4000; (sample & expMask) === 0 && exponent > 0; expMask >>= 1) {
    exponent--;
  }

  const mantissa = (sample >> (exponent + 3)) & 0x0f;
  return ~(sign | (exponent << 4) | mantissa) & 0xff;
}


  /**
   * Apply noise gate to reduce background noise
   */
  static applyNoiseGate(buffer: Uint8Array, threshold: number = 500): Uint8Array {
    const pcm16View = new Int16Array(buffer.buffer);

    for (let i = 0; i < pcm16View.length; i++) {
      if (Math.abs(pcm16View[i]) < threshold) {
        pcm16View[i] = 0;
      }
    }

    return new Uint8Array(pcm16View.buffer);
  }

  /**
   * Apply soft limiting to prevent clipping
   */
  static applySoftLimiting(buffer: Uint8Array, threshold: number = 28000): Uint8Array {
    const pcm16View = new Int16Array(buffer.buffer);

    for (let i = 0; i < pcm16View.length; i++) {
      const sample = pcm16View[i];
      const absample = Math.abs(sample);

      if (absample > threshold) {
        const ratio = threshold / absample;
        const softRatio = ratio + (1 - ratio) * 0.3; // Soft knee
        pcm16View[i] = Math.round(sample * softRatio);
      }
    }

    return new Uint8Array(pcm16View.buffer);
  }

  /**
   * Smooth audio transitions to reduce clicks and pops
   */
  static smoothTransition(buffer: Uint8Array, fadeLength: number = 10): Uint8Array {
    const pcm16View = new Int16Array(buffer.buffer);

    // Fade in
    for (let i = 0; i < Math.min(fadeLength, pcm16View.length); i++) {
      const factor = i / fadeLength;
      pcm16View[i] = Math.round(pcm16View[i] * factor);
    }

    // Fade out
    const startFadeOut = Math.max(0, pcm16View.length - fadeLength);
    for (let i = startFadeOut; i < pcm16View.length; i++) {
      const factor = (pcm16View.length - i) / fadeLength;
      pcm16View[i] = Math.round(pcm16View[i] * factor);
    }

    return new Uint8Array(pcm16View.buffer);
  }

  /* ================================
     48 kHz → 8 kHz (÷6)
     ================================ */
  static resample48kTo8k(input: Int16Array): Int16Array {
    const ratio = 6;
    const outLen = Math.floor(input.length / ratio);
    const out = new Int16Array(outLen);

    for (let i = 0; i < outLen; i++) {
      out[i] = input[i * ratio];
    }

    return out;
  }

  /* ================================
     24 kHz → 8 kHz (÷3)
     ================================ */
  static resample24kTo8k(input: Int16Array): Int16Array {
    const ratio = 3;
    const outLen = Math.floor(input.length / ratio);
    const out = new Int16Array(outLen);

    for (let i = 0; i < outLen; i++) {
      out[i] = input[i * ratio];
    }

    return out;
  }

  /* ================================
     ✅ 16 kHz → 8 kHz (÷2)  ← NEW
     ================================ */
  static resample16kTo8k(input: Int16Array): Int16Array {
    const ratio = 2;
    const outLen = Math.floor(input.length / ratio);
    const out = new Int16Array(outLen);

    for (let i = 0; i < outLen; i++) {
      out[i] = input[i * ratio];
    }

    return out;
  }

  

  /* ================================
     8 kHz → 16 kHz (×2)  ← Optional
     ================================ */
  // static resample8kTo16k(input: Int16Array): Int16Array {
  //   const ratio = 2;
  //   const out = new Int16Array(input.length * ratio);

  //   for (let i = 0; i < input.length; i++) {
  //     const v = input[i];
  //     const idx = i * ratio;
  //     out[idx] = v;
  //     out[idx + 1] = v;
  //   }

  //   return out;
  // }

  static resample8kTo16k(pcm16_8k: Uint8Array | Int16Array): Uint8Array {
  const inSamples = pcm16_8k.length / 2;
  const out = new Uint8Array(inSamples * 4); // 2× samples @ 16k

  let o = 0;
  for (let i = 0; i < inSamples; i++) {
    const s = pcm16_8k instanceof Int16Array
      ? pcm16_8k[i]
      : (pcm16_8k[i * 2] | (pcm16_8k[i * 2 + 1] << 8));

    // duplicate each sample → simple linear upsample
    out[o++] = s & 0xff;
    out[o++] = (s >> 8) & 0xff;
    out[o++] = s & 0xff;
    out[o++] = (s >> 8) & 0xff;
  }
  return out;
}

  /* ================================
     Utility: concat Int16 buffers
     ================================ */
  static concatInt16(a: Int16Array, b: Int16Array): Int16Array {
    const out = new Int16Array(a.length + b.length);
    out.set(a, 0);
    out.set(b, a.length);
    return out;
  }

  /* ================================
     Utility: split into 20ms frames
     ================================ */
  static splitInto20msFrames(
    buffer: Int16Array,
    frameSize: number = 160
  ): { frames: Int16Array[]; remainder: Int16Array } {
    const frames: Int16Array[] = [];
    let offset = 0;

    while (buffer.length - offset >= frameSize) {
      frames.push(buffer.slice(offset, offset + frameSize));
      offset += frameSize;
    }

    const remainder = buffer.slice(offset);
    return { frames, remainder };
  }

}

export default AudioConverter;