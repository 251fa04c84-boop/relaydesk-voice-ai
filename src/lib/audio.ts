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
  const binary = atob(base64);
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
      this.ctx = new AudioContext({ sampleRate: 24000 });
      this.nextStartTime = this.ctx.currentTime;
    }
    if (this.ctx.state === 'suspended') {
      void this.ctx.resume();
    }
    return this.ctx;
  }

  enqueueBase64Pcm(base64: string): void {
    const ctx = this.ensureContext();
    const samples = base64Pcm16ToFloat32(base64);
    if (samples.length === 0) return;

    this.onLevel?.(computeRmsLevel(samples));

    const buffer = ctx.createBuffer(1, samples.length, 24000);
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
  }

  interrupt(): void {
    for (const src of this.sources) {
      try {
        src.stop();
      } catch {
        // Ignore stopped node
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
      void this.ctx.close();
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
}): Promise<{ stop: () => void }> {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      channelCount: 1,
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    },
  });

  const ctx = new AudioContext({ sampleRate: 16000 });
  if (ctx.state === 'suspended') {
    await ctx.resume();
  }
  const source = ctx.createMediaStreamSource(stream);
  const processor = ctx.createScriptProcessor(4096, 1, 1);

  processor.onaudioprocess = (event) => {
    const channelData = event.inputBuffer.getChannelData(0);
    if (params.isMutedRef.current) {
      params.onChunk('', 0);
      return;
    }
    const rms = computeRmsLevel(channelData);
    const base64 = float32ToBase64Pcm16(channelData);
    params.onChunk(base64, rms);
  };

  source.connect(processor);
  processor.connect(ctx.destination);

  return {
    stop: () => {
      try {
        processor.disconnect();
        source.disconnect();
      } catch {
        // Ignore already disconnected nodes
      }
      for (const track of stream.getTracks()) {
        track.stop();
      }
      if (ctx.state !== 'closed') {
        void ctx.close();
      }
    },
  };
}
