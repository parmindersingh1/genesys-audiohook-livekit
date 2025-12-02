import EventEmitter from "events";
import {
  Room,
  RoomEvent,
  TrackKind,
  RemoteAudioTrack,
  AudioStream,
  AudioFrame,
  AudioSource,
  LocalAudioTrack,
  TrackPublishOptions,
  TrackSource,
} from "@livekit/rtc-node";
import { config } from "dotenv";
import AudioConverter from "../utils/audio-converter";
import { getLiveKitConfig, LiveKitConfig } from "../config/livekit-config";
import { AccessToken } from "livekit-server-sdk";

config();

const CHANNELS = 1;

// Genesys side (downlink)
const GENESYS_SAMPLE_RATE = 8000;
const GENESYS_FRAME_MS = 20;
const GENESYS_SAMPLES_PER_FRAME = (GENESYS_SAMPLE_RATE * GENESYS_FRAME_MS) / 1000; // 160

// LiveKit publish side (uplink)
const LIVEKIT_PUBLISH_RATE = Number(process.env.LIVEKIT_PUBLISH_RATE || 16000); // <– 16k to match your agent
const LIVEKIT_FRAME_MS = 20;
const LIVEKIT_SAMPLES_PER_FRAME =
  (LIVEKIT_PUBLISH_RATE * LIVEKIT_FRAME_MS) / 1000; // 320 @ 16k
const LIVEKIT_BYTES_PER_FRAME = LIVEKIT_SAMPLES_PER_FRAME * 2; // PCM16

export class LiveKitService extends EventEmitter {
  private room: Room | null = null;
  private isConnected = false;
  private activeTrackSid: string | null = null;

  private config: LiveKitConfig;
  private roomName: string;

  private audioSource: AudioSource | null = null;
  private localAudioTrack: LocalAudioTrack | null = null;

  // Remote → Genesys
  private agentResampleBuffer: Int16Array = new Int16Array(0);

  // Genesys → LiveKit (uplink) PCM16 buffer at LIVEKIT_PUBLISH_RATE
  // private uplinkPcm16Buffer: Buffer = Buffer.alloc(0);
  private uplinkPcm16Buffer: Int16Array = new Int16Array(0);

  private readonly MAX_UPLINK_BUFFER_SIZE = 5 * LIVEKIT_BYTES_PER_FRAME;

  constructor(private readonly mobileNumber: string) {
    super();
    this.config = getLiveKitConfig();
    this.roomName = `${Date.now()}_${mobileNumber.replace(/[^0-9]/g, "")}`;
  }

  // ---------- CLOUD TOKEN ----------
  private async createToken() {
    const token = new AccessToken(
      process.env.LIVEKIT_API_KEY,
      process.env.LIVEKIT_API_SECRET,
      { identity: 'wav-recorder' }
    );

    token.addGrant({
      room: this.config.roomName,
      roomJoin: true,
      canSubscribe: true,
      canPublish: true,

    });

    return token.toJwt();
  }

  // ---------- TOKEN ----------
  private async generateAccessToken(): Promise<string> {
    const response = await fetch(this.config.tokenApiUrl, {
      method: "POST",
      headers: {
        accept: "application/json, text/plain, */*",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        identity: this.mobileNumber,
        metadata: {
          email: this.config.email,
          mobile_number: this.mobileNumber,
          stt: "Self-Hosted",
          llm: "Self-Hosted",
          tts: "Self-Hosted",
          orgId: this.config.orgId,
        },
      }),
    });

    if (!response.ok) {
      throw new Error(
        `Token API request failed: ${response.status} ${response.statusText}`
      );
    }

    const data = await response.json();
    if (!data.token) {
      throw new Error("No token received from API");
    }
    return data.token;
  }

  // ---------- CONNECT ----------
  async connect(): Promise<void> {
    if (this.isConnected) return;

    console.log("🔑 Joining LiveKit room: playground-rTUO-pwrZ");

    // const jwt = await this.createToken();
    const jwt = await this.generateAccessToken();
    this.room = new Room();
    this.setupEvents();

    await this.room.connect(this.config.wsUrl!, jwt, {
      autoSubscribe: true,
      dynacast: true,
    });

    // ✅ AudioSource @ LIVEKIT_PUBLISH_RATE (e.g. 16k)
    this.audioSource = new AudioSource(LIVEKIT_PUBLISH_RATE, CHANNELS);

    // ✅ Local track from that source
    this.localAudioTrack = LocalAudioTrack.createAudioTrack(
      "genesys-mic",
      this.audioSource
    );

    const options = new TrackPublishOptions();
    options.source = TrackSource.SOURCE_MICROPHONE;

    // Publish like the WAV example
    await this.room.localParticipant?.publishTrack(
      this.localAudioTrack,
      options
    );

    console.log(
      "🎙 Local Genesys microphone track published @",
      LIVEKIT_PUBLISH_RATE,
      "Hz"
    );

    this.isConnected = true;
    this.emit("connected");
  }

  // ---------- REMOTE (AGENT) → GENESYS (already mostly OK) ----------
  private setupEvents(): void {
    if (!this.room) return;

    this.room.on(RoomEvent.Disconnected, () => {
      this.isConnected = false;
      this.emit("disconnected");
    });

    this.room.on(
      RoomEvent.TrackSubscribed,
      async (track, publication, participant) => {
        console.log("subscribed to track", track.sid, participant.identity);

        if (track.kind !== TrackKind.KIND_AUDIO) return;

        const stream = new AudioStream(track as RemoteAudioTrack);
        this.activeTrackSid = track.sid ?? null;

        console.log("🎧 Agent audio stream started");

        try {
          for await (const frame of stream as unknown as AsyncIterable<AudioFrame>) {
            if (!this.activeTrackSid) return;

            const inputRate = frame.sampleRate;
            const inputPcm = frame.data; // Int16Array

            let resampled8k: Int16Array;

            if (inputRate === 48000) {
              resampled8k = AudioConverter.resample48kTo8k(inputPcm);
            } else if (inputRate === 24000) {
              resampled8k = AudioConverter.resample24kTo8k(inputPcm);
            } else if (inputRate === 16000) {
              resampled8k = AudioConverter.resample16kTo8k(inputPcm);
            } else if (inputRate === 8000) {
              resampled8k = inputPcm;
            } else {
              console.warn("⚠️ Unsupported sample rate:", inputRate);
              continue;
            }

            // Append for 20ms frames
            this.agentResampleBuffer = AudioConverter.concatInt16(
              this.agentResampleBuffer,
              resampled8k
            );

            while (
              this.agentResampleBuffer.length >= GENESYS_SAMPLES_PER_FRAME
            ) {
              const frame160 = this.agentResampleBuffer.slice(
                0,
                GENESYS_SAMPLES_PER_FRAME
              );
              this.agentResampleBuffer =
                this.agentResampleBuffer.slice(GENESYS_SAMPLES_PER_FRAME);

              // Convert PCM16 → PCMU for Genesys
              const pcmu = AudioConverter.convertPcm16ToPcmu(frame160);

              // 160 bytes expected
              if (pcmu.length !== 160) {
                console.warn("PCMU frame not 160 bytes:", pcmu.length);
                continue;
              }

              this.emit("audio", pcmu); // → Session → Genesys
            }
          }
        } catch (err) {
          console.error("Audio stream error:", err);
        }
      }
    );
  }

  // ---------- GENESYS (PCMU 8k) → LIVEKIT (PCM16 @ 16k) ----------
 sendUserAudio(pcmuData: Uint8Array) {
  if (!this.audioSource || !this.isConnected) return;

  // 1) PCMU → PCM16 @ 8k
  const pcm16_8k = AudioConverter.convertPcmuToPcm16(pcmuData); // Int16Array length = 160

  // 2) Append to uplink buffer
  this.uplinkPcm16Buffer = AudioConverter.concatInt16(
    this.uplinkPcm16Buffer,
    pcm16_8k
  );

  // 3) While we have at least one 20ms frame (160 samples @ 8k) → send to LiveKit
  while (this.uplinkPcm16Buffer.length >= GENESYS_SAMPLES_PER_FRAME) {
    const frameSamples = this.uplinkPcm16Buffer.slice(0, GENESYS_SAMPLES_PER_FRAME);
    this.uplinkPcm16Buffer = this.uplinkPcm16Buffer.slice(GENESYS_SAMPLES_PER_FRAME);

    const frame = new AudioFrame(
      frameSamples,                 // Int16Array
      GENESYS_SAMPLE_RATE,          // 8000
      CHANNELS,                     // 1
      GENESYS_SAMPLES_PER_FRAME     // 160
    );

    this.audioSource.captureFrame(frame);
  }
}




  // ---------- DISCONNECT ----------
  async disconnect(): Promise<void> {  // Make async
    if (this.localAudioTrack) {
      await this.localAudioTrack.close();  // Explicitly deallocate source/track (matches example)
      this.localAudioTrack = null;
    }
    this.audioSource = null;
    // this.uplinkPcm16Buffer = Buffer.alloc(0);  // Clear buffer
    this.uplinkPcm16Buffer = new Int16Array(0);  // Clear buffer
    this.room?.disconnect();
    this.room = null;
    this.activeTrackSid = null;
    this.isConnected = false;
    this.emit("disconnected");
  }

  getConnectionStatus(): boolean {
    return this.isConnected;
  }

  sendMessage(_data: any) { }
}
