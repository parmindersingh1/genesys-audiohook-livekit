// livekit-service.ts (full corrected version with data channel audio)
import EventEmitter from 'events';
import { getLiveKitConfig } from '../config/livekit-config';
import AudioConverter from '../utils/audio-converter';
import {
  Room,
  LocalAudioTrack,
  AudioSource,
  AudioFrame,
  TrackSource,
  TrackPublishOptions,
  RemoteAudioTrack,
  Participant,
  RoomEvent,
  Track
} from '@livekit/rtc-node';  // Node.js realtime SDK

const SAMPLE_RATE = 8000;  // Match Genesys
const FRAME_DURATION_MS = 20;
const SAMPLES_PER_FRAME = (SAMPLE_RATE * FRAME_DURATION_MS) / 1000;  // 160 samples
const AUDIO_QUEUE_MAX = 5;  // ~100ms buffer

export class LiveKitService extends EventEmitter {
  private room: Room | null = null;
  private localAudioTrack: LocalAudioTrack | null = null;
  private audioSource: AudioSource | null = null;
  private isConnected = false;
  private userPhoneNumber: string;
  private roomName: string;
  private config: any;

  // Audio queues (for data channel sending)
  private userAudioQueue: Uint8Array[] = [];
  private agentAudioQueue: Uint8Array[] = [];
  private audioInterval: NodeJS.Timeout | null = null;

  constructor(phoneNumber: string) {
    super();
    this.config = getLiveKitConfig();
    this.userPhoneNumber = phoneNumber;
    this.roomName = `${this.config.roomPrefix}_${Date.now()}_${phoneNumber.replace(/[^0-9]/g, '')}`;
  }

  private async generateAccessToken(): Promise<string> {
    // Your existing token method (unchanged)
    try {
      const response = await fetch(this.config.tokenApiUrl, {
        method: 'POST',
        headers: {
          'accept': 'application/json, text/plain, */*',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          identity: this.userPhoneNumber,
          metadata: {
            email: this.config.email,
            mobile_number: this.userPhoneNumber,
            stt: "Self-Hosted",
            llm: "Self-Hosted", 
            tts: "Self-Hosted",
            orgId: this.config.orgId
          }
        })
      });

      if (!response.ok) {
        throw new Error(`Token API request failed: ${response.status} ${response.statusText}`);
      }

      const data = await response.json();
      if (!data.token) {
        throw new Error('No token received from API');
      }
      return data.token;
    } catch (error: any) {
      console.error('Error generating access token:', error);
      throw new Error(`Failed to generate access token: ${error.message}`);
    }
  }

  async connect(): Promise<void> {
    if (this.isConnected) throw new Error('Already connected');

    try {
      const token = await this.generateAccessToken();
      this.room = new Room();  // No args
      this.setupEventListeners();

      await this.room.connect(this.config.wsUrl, token);  // No connect options
      this.isConnected = true;

      // Optional: Setup local track if needed for other features (e.g., metadata)
      await this.createCustomLocalAudioTrack();  // Silent track for presence
      this.startAudioProcessing();

      this.emit('connected');
      console.log('Connected to LiveKit with data channel audio bridge');
    } catch (error) {
      this.emit('error', error);
      throw error;
    }
  }

  private setupEventListeners(): void {
    if (!this.room) return;

    this.room.on(RoomEvent.Connected, () => this.emit('call_started'));
    this.room.on(RoomEvent.Disconnected, () => {
      this.isConnected = false;
      this.stopAudioProcessing();
      this.emit('disconnected');
    });

    // Optional: Listen for remote tracks (for metadata/events, but audio via data)
    this.room.on(RoomEvent.TrackSubscribed, (track: Track, publication, participant: Participant) => {
      if (track.kind === 'audio' && participant?.identity !== this.userPhoneNumber) {
        console.log('Agent audio track subscribed (using data channel for frames)');
      }
    });

    // Handle data messages (audio + transcripts)
    this.room.on(RoomEvent.DataReceived, (payload: Uint8Array, participant: Participant | undefined) => {
      const message = JSON.parse(new TextDecoder().decode(payload));
      this.handleDataMessage(message, participant);
    });
  }

  // Create silent local track for room presence (optional; remove if not needed)
  private async createCustomLocalAudioTrack(): Promise<void> {
    if (!this.room) return;

    // Create silent AudioSource
    this.audioSource = new AudioSource(SAMPLE_RATE, 1);  // 8kHz, mono

    // Create LocalAudioTrack from source (fixed: static method, 2 args)
    this.localAudioTrack = LocalAudioTrack.createAudioTrack('genesys-bridge', this.audioSource);

    // Publish with options (set source here)
    const options = new TrackPublishOptions();
    options.source = TrackSource.SOURCE_MICROPHONE;
    await this.room?.localParticipant?.publishTrack(this.localAudioTrack, options);

    console.log('Silent local audio track published for presence');
  }

  // Inject Genesys audio (PCMU → PCM16 → data message)
  sendUserAudio(pcmuBuffer: Uint8Array): void {
    if (!this.isConnected || this.userAudioQueue.length >= AUDIO_QUEUE_MAX) return;
    this.userAudioQueue.push(pcmuBuffer);
  }

  private processUserAudioQueue(): void {
    if (this.userAudioQueue.length === 0 || !this.isConnected) return;

    const pcmuChunk = this.userAudioQueue.shift()!;
    const pcm16Chunk = AudioConverter.convertPcmuToPcm16(pcmuChunk);  // To PCM16

    // Create AudioFrame for validation (optional; can skip if not using source)
    const frame = new AudioFrame(
      new Int16Array(pcm16Chunk.buffer),  // data
      SAMPLE_RATE,  // sampleRate
      1,  // numChannels
      SAMPLES_PER_FRAME  // samplesPerChannel
    );

    // Send as data message (agent processes PCM16)
    this.sendDataMessage({
      type: 'audio_data',
      data: Array.from(pcm16Chunk),  // Array for JSON
      sampleRate: SAMPLE_RATE,
      format: 'pcm16'
    });

    console.log('Sent user audio data via channel:', frame.samplesPerChannel, 'samples');
  }

  // Handle agent audio from data channel
  private handleDataMessage(message: any, participant?: Participant): void {
    switch (message.type) {
      case 'audio_data':
        // Convert agent PCM16 → PCMU for Genesys
        const pcm16Chunk = new Uint8Array(message.data);
        const pcmuChunk = AudioConverter.convertPcm16ToPcmu(pcm16Chunk);
        this.agentAudioQueue.push(pcmuChunk);
        this.emit('agent_audio', pcmuChunk);  // Forward to Session
        console.log('Received agent audio data via channel:', pcm16Chunk.length, 'bytes');
        break;
      case 'transcript':
        this.emit('transcript', { text: message.text, isFinal: message.isFinal, role: 'agent' });
        break;
      case 'agent_response':
        this.emit('agent_response', message);
        break;
      case 'dtmf_digits':
        this.emit('dtmf', message.digits);
        break;
    }
  }

  // Send data message (used for audio + events)
  async sendDataMessage(message: any): Promise<void> {
    if (!this.room?.localParticipant) return;
    const data = new TextEncoder().encode(JSON.stringify(message));
    await this.room.localParticipant.publishData(data, { reliable: true });  // Reliable for audio
  }

  private startAudioProcessing(): void {
    this.audioInterval = setInterval(() => this.processUserAudioQueue(), FRAME_DURATION_MS);
  }

  private stopAudioProcessing(): void {
    if (this.audioInterval) clearInterval(this.audioInterval);
    this.userAudioQueue = [];
    this.agentAudioQueue = [];
  }

  disconnect(): void {
    this.stopAudioProcessing();
    this.room?.disconnect();
    this.isConnected = false;
    this.emit('disconnected');
  }

  getConnectionStatus(): boolean { return this.isConnected; }
}