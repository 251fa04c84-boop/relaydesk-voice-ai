export const LIVE_INPUT_SAMPLE_RATE = 16000;
export const LIVE_OUTPUT_SAMPLE_RATE = 24000;

/**
 * Downsample mono Float32 PCM samples to 16 kHz for Gemini Live input.
 * Returns the original array unchanged when the browser AudioContext already runs at 16 kHz.
 */
export function downsampleTo16kHz(samples: Float32Array, inputSampleRate: number): Float32Array {
  if (!Number.isFinite(inputSampleRate) || inputSampleRate <= 0) return samples;
  if (Math.abs(inputSampleRate - LIVE_INPUT_SAMPLE_RATE) < 1) {
    return samples;
  }
  const ratio = inputSampleRate / LIVE_INPUT_SAMPLE_RATE;
  const outputLength = Math.max(1, Math.floor(samples.length / ratio));
  const result = new Float32Array(outputLength);
  for (let i = 0; i < outputLength; i++) {
    const start = Math.floor(i * ratio);
    const end = Math.min(samples.length, Math.max(start + 1, Math.floor((i + 1) * ratio)));
    let sum = 0;
    for (let j = start; j < end; j++) {
      sum += samples[j];
    }
    result[i] = sum / (end - start);
  }
  return result;
}

export function float32ToBase64Pcm16(samples: Float32Array): string {
  const buffer = new ArrayBuffer(samples.length * 2);
  const view = new DataView(buffer);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

export function base64Pcm16ToFloat32(base64: string): Float32Array {
  if (!base64 || typeof base64 !== 'string') return new Float32Array(0);
  let binary: string;
  try {
    binary = atob(base64);
  } catch {
    return new Float32Array(0);
  }
  if (binary.length < 2 || binary.length % 2 !== 0) {
    return new Float32Array(0);
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const sampleCount = Math.floor(bytes.byteLength / 2);
  const out = new Float32Array(sampleCount);
  for (let i = 0; i < sampleCount; i++) {
    out[i] = view.getInt16(i * 2, true) / 0x8000;
  }
  return out;
}

export function computeRmsLevel(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i++) {
    sum += samples[i] * samples[i];
  }
  return Math.min(1, Math.sqrt(sum / samples.length) * 3.8);
}

export class GaplessPcmPlayer {
  private ctx: AudioContext | null = null;
  private nextStartTime = 0;
  private sources = new Set<AudioBufferSourceNode>();
  private onLevel?: (level: number) => void;

  constructor(onLevel?: (level: number) => void) {
    this.onLevel = onLevel;
  }

  private ensureContext(): AudioContext {
    if (!this.ctx || this.ctx.state === 'closed') {
      this.ctx = new AudioContext({ sampleRate: LIVE_OUTPUT_SAMPLE_RATE });
      this.nextStartTime = this.ctx.currentTime;
    }
    if (this.ctx.state === 'suspended') {
      void this.ctx.resume().catch(() => {
        // Ignore resume rejection if browser requires another gesture
      });
    }
    return this.ctx;
  }

  enqueueBase64Pcm(base64: string): boolean {
    const samples = base64Pcm16ToFloat32(base64);
    if (samples.length === 0) return false;

    const ctx = this.ensureContext();
    this.onLevel?.(computeRmsLevel(samples));

    const buffer = ctx.createBuffer(1, samples.length, LIVE_OUTPUT_SAMPLE_RATE);
    buffer.getChannelData(0).set(samples);

    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(ctx.destination);

    const startAt = Math.max(ctx.currentTime + 0.02, this.nextStartTime);
    source.start(startAt);
    this.nextStartTime = startAt + buffer.duration;

    this.sources.add(source);
    source.onended = () => {
      this.sources.delete(source);
      if (this.sources.size === 0) {
        this.onLevel?.(0);
      }
    };
    return true;
  }

  hasQueuedAudio(): boolean {
    return this.sources.size > 0;
  }

  interrupt(): void {
    for (const src of this.sources) {
      // Detach handler first so stopping old nodes cannot clear level meter for a newer turn
      src.onended = null;
      try {
        src.stop();
        src.disconnect();
      } catch {
        // Ignore already stopped node
      }
    }
    this.sources.clear();
    if (this.ctx && this.ctx.state !== 'closed') {
      this.nextStartTime = this.ctx.currentTime;
    }
    this.onLevel?.(0);
  }

  dispose(): void {
    this.interrupt();
    if (this.ctx && this.ctx.state !== 'closed') {
      void this.ctx.close().catch(() => {
        // Ignore close failure
      });
    }
    this.ctx = null;
  }
}

export async function playBase64Wav(base64Wav: string): Promise<HTMLAudioElement> {
  const audio = new Audio(`data:audio/wav;base64,${base64Wav}`);
  await audio.play();
  return audio;
}

export async function startMicPcmCapture(params: {
  onChunk: (base64Pcm16: string, rms: number) => void;
  isMutedRef: { current: boolean };
}): Promise<{ stop: () => void; sampleRate: number }> {
  if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
    const err = new Error('Microphone capture is not supported in this browser or context.');
    err.name = 'NotSupportedError';
    throw err;
  }

  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      channelCount: 1,
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    },
  });

  let ctx: AudioContext | null = null;
  let source: MediaStreamAudioSourceNode | null = null;
  let processor: ScriptProcessorNode | null = null;
  let stopped = false;

  const stop = () => {
    if (stopped) return;
    stopped = true;
    try {
      if (processor) {
        processor.onaudioprocess = null;
        processor.disconnect();
      }
      source?.disconnect();
    } catch {
      // Ignore already disconnected nodes
    }
    for (const track of stream.getTracks()) {
      try {
        track.stop();
      } catch {
        // Ignore track stop errors
      }
    }
    if (ctx && ctx.state !== 'closed') {
      void ctx.close().catch(() => {
        // Ignore close errors
      });
    }
  };

  try {
    ctx = new AudioContext({ sampleRate: LIVE_INPUT_SAMPLE_RATE });
    if (ctx.state === 'suspended') {
      await ctx.resume();
    }
    const actualSampleRate = ctx.sampleRate;
    source = ctx.createMediaStreamSource(stream);
    processor = ctx.createScriptProcessor(2048, 1, 1);

    processor.onaudioprocess = (event) => {
      if (stopped) return;
      if (params.isMutedRef.current) {
        params.onChunk('', 0);
        return;
      }
      const raw = event.inputBuffer.getChannelData(0);
      const resampled = downsampleTo16kHz(raw, actualSampleRate);
      const rms = computeRmsLevel(resampled);
      const base64 = float32ToBase64Pcm16(resampled);
      params.onChunk(base64, rms);
    };

    source.connect(processor);
    processor.connect(ctx.destination);

    return { stop, sampleRate: LIVE_INPUT_SAMPLE_RATE };
  } catch (err) {
    stop();
    throw err;
  }
}
