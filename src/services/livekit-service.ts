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
import { getLiveKitConfig } from "../config/livekit-config";
import { Buffer } from "buffer";

config();

const CHANNELS = 1;

// Genesys / telephony side
const LIVEKIT_SAMPLE_RATE = Number(process.env.LIVEKIT_SAMPLE_RATE || 16000);
const GENESYS_SAMPLE_RATE = Number(process.env.GENESYS_SAMPLE_RATE || 8000);
const GENESYS_FRAME_MS = 20;
const GENESYS_SAMPLES_PER_FRAME = Math.floor(
  (GENESYS_SAMPLE_RATE * GENESYS_FRAME_MS) / 1000
); // 160 @ 8k
const BYTES_PER_SAMPLE = 2;
const GENESYS_BYTES_PER_FRAME =
  GENESYS_SAMPLES_PER_FRAME * CHANNELS * BYTES_PER_SAMPLE;

// "pcm16" or "pcmu" (if your Genesys stream is actually G.711 μ-law)
const GENESYS_ENCODING =
  (process.env.GENESYS_ENCODING || "pcm16").toLowerCase();

export class LiveKitService extends EventEmitter {
  private room: Room | null = null;
  private isConnected = false;
  private activeTrackSid: string | null = null;

  private config: any = null;
  private roomName: string;

  private audioSource: AudioSource | null = null;
  private localAudioTrack: LocalAudioTrack | null = null;

  // Rolling buffer for Genesys → LiveKit uplink
  private uplinkPartialBuffer: Buffer = Buffer.alloc(0);

  // Rolling buffer for agent → Genesys downlink (you already had this)
  private agentResampleBuffer: Int16Array = new Int16Array(0);

  constructor(private readonly mobileNumber: string) {
    super();
    this.config = getLiveKitConfig();
    this.roomName = `${Date.now()}_${mobileNumber.replace(/[^0-9]/g, "")}`;
  }

  // -------- TOKEN (via your API) --------
  private async generateAccessToken(): Promise<string> {
    try {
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
    } catch (error: any) {
      console.error("Error generating access token:", error);
      throw new Error(`Failed to generate access token: ${error.message}`);
    }
  }

  // -------- CONNECT --------
  async connect(): Promise<void> {
    if (this.isConnected) return;

    console.log("🔑 Joining LiveKit room:", this.roomName);

    const jwt = await this.generateAccessToken();
    this.room = new Room();
    this.setupEvents();

    await this.room.connect(this.config.wsUrl!, jwt, {
      autoSubscribe: true,
      dynacast: true,
    });

    // Create & publish Genesys mic track to LiveKit
    this.audioSource = new AudioSource(LIVEKIT_SAMPLE_RATE, CHANNELS);

    this.localAudioTrack = LocalAudioTrack.createAudioTrack(
      "genesys-mic",
      this.audioSource
    );

    const options = new TrackPublishOptions();
    options.source = TrackSource.SOURCE_MICROPHONE;

    await this.room.localParticipant?.publishTrack(
      this.localAudioTrack,
      options
    );

    console.log(
      "🎙 Local Genesys microphone track published @",
      GENESYS_SAMPLE_RATE,
      "Hz"
    );

    this.isConnected = true;
    this.emit("connected");
  }

  // -------- RECEIVE AUDIO FROM AGENT (LiveKit → Genesys) --------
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
        if (!track.sid) return;
        this.activeTrackSid = track.sid;

        console.log("🎧 Agent audio stream started");

        try {
          for await (const frame of stream as AsyncIterable<AudioFrame>) {
            if (!this.activeTrackSid) return;

            const inputRate = frame.sampleRate; // 8k / 16k / 24k / 48k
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

              const pcmBytes = new Uint8Array(frame160.buffer);

              const pcm16 = new Int16Array(frame160.buffer);
              const pcmu = AudioConverter.convertPcm16ToPcmu(pcm16);

              this.emit("audio", pcmu); // → Session → Genesys
            }
          }
        } catch (err) {
          console.error("Audio stream error:", err);
        }
      }
    );
  }

  // -------- SEND AUDIO TO LIVEKIT (Genesys → Agent) --------
  // data = audio from Genesys (usually PCM16 8k, 20ms = 320 bytes)
  sendUserAudio(pcmuData: Uint8Array) {
    if (!this.audioSource || !this.isConnected) return;

    // ✅ PCMU → PCM16 @ 8k
    const pcm16_8k = AudioConverter.convertPcmuToPcm16(pcmuData);

    // ✅ UPSAMPLE 8k → 16k BEFORE LiveKit
    const pcm16_16k = AudioConverter.resample8kTo16k(pcm16_8k);

    const frame = new AudioFrame(
      new Int16Array(pcm16_16k.buffer),
      16000,                    // ✅ SEND 16k TO LIVEKIT
      1,
      pcm16_16k.length / 2
    );

    this.audioSource.captureFrame(frame);
  }

  // -------- DISCONNECT --------
  disconnect(): void {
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
