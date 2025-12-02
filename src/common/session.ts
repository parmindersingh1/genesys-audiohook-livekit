import { v4 as uuid } from "uuid";
import { WebSocket } from "ws";
import { MessageHandlerRegistry } from "./../websocket/message-handlers/message-handler-registry";
import { LiveKitService } from "../services/livekit-service";
import { DTMFService } from "../services/dtmf-service";
import { MessageBase, ClientMessage } from "../protocol/message";

// Expanded interfaces for better type safety
interface ExtendedMessageBase extends MessageBase {
  type: string;
  parameters: Record<string, any>;
  serverseq?: number;
  clientseq?: number;
}

interface TextMessage extends ExtendedMessageBase {
  text?: string;
  isFinal?: boolean;
  confidence?: number;
}

interface TranscriptEventData {
  id: string;
  channelId: number;
  isFinal: boolean;
  disposition?: string;
  text?: string;
  confidence?: number;
  alternatives: Array<{
    confidence: number;
    interpretations: Array<{
      type: string;
      transcript: string;
    }>;
  }>;
}

interface TranscriptEvent {
  type: string;
  data: TranscriptEventData;
}

interface SelectedMedia {
  channels: number[];
}

interface InputVariables {
  [key: string]: any;
}

export class Session {
  private readonly MAXIMUM_BINARY_MESSAGE_SIZE: number = 64000;
  private disconnecting: boolean = false;
  private closed: boolean = false;
  private ws: WebSocket;

  // Nullable properties
  private messageHandlerRegistry: MessageHandlerRegistry;
  private livekitService: LiveKitService | null = null;
  private dtmfService: DTMFService | null = null;

  // Session-specific properties
  private url: string;
  private clientSessionId: string;
  private userPhoneNumber: string;
  private conversationId?: string;
  private lastServerSequenceNumber: number = 0;
  private lastClientSequenceNumber: number = 0;
  private inputVariables: InputVariables = {};
  private selectedMedia?: SelectedMedia;
  private isCapturingDTMF: boolean = false;
  private isAudioPlaying: boolean = false;

  // Rate limiting properties
  private audioBuffer: Uint8Array[] = [];
  private audioBufferSize: number = 0;
  private audioSendInterval: NodeJS.Timeout | null = null;
  // private readonly maxAudioBufferSize: number = 16000; // 2 seconds at 8kHz
  // private readonly audioSendRate: number = 100; // Send every 100ms

  // Transcript rate limiting
  private lastTranscriptSent: number = 0;
  private readonly transcriptMinInterval: number = 50; // Minimum 50ms between transcripts
  private transcriptBuffer: {
    transcript: string;
    confidence: number;
    isFinal: boolean;
    role?: string;
  } | null = null;
  private transcriptTimer: NodeJS.Timeout | null = null;
  
  // General message rate limiting
  private messageQueue: ExtendedMessageBase[] = [];
  private isProcessingQueue: boolean = false;
  private readonly messageInterval: number = 20; // 20ms between messages
  
  // Audio chunk size control
  // private readonly audioChunkSize: number = 1600; // 200ms chunks at 8kHz


  // private readonly audioChunkSize: number = 320; // exactly 20ms frame
  // private readonly audioSendRate: number = 20; 


    // ✅ 2 seconds max buffer
  private readonly maxAudioBufferSize = 16000;

  // ✅ Send every 100ms (10 messages/sec → safe for Genesys)
  private readonly audioSendRate = 100;

  // ✅ 1600 bytes = 200ms of audio (safe)
  private readonly audioChunkSize = 1600;

  constructor(
    ws: WebSocket, 
    sessionId: string, 
    url: string, 
    phoneNumber: string
  ) {
    this.ws = ws;
    this.messageHandlerRegistry = new MessageHandlerRegistry();
    this.url = url;
    this.clientSessionId = sessionId;
    this.userPhoneNumber = phoneNumber;
  }

  close(): void {
    if (this.closed) {
      return;
    }

    // Clear all timers and intervals
    if (this.audioSendInterval) {
      clearInterval(this.audioSendInterval);
    }
    if (this.transcriptTimer) {
      clearTimeout(this.transcriptTimer);
    }

    if (this.livekitService) {
      this.livekitService.disconnect();
    }

    try {
      this.ws.close();
    } catch {}
    console.log("***********************");
    this.closed = true;
  }

  setConversationId(conversationId: string): void {
    this.conversationId = conversationId;
  }

  setInputVariables(inputVariables: InputVariables): void {
    this.inputVariables = inputVariables;
  }

  setSelectedMedia(selectedMedia: SelectedMedia): void {
    this.selectedMedia = selectedMedia;
  }

  setIsAudioPlaying(isAudioPlaying: boolean): void {
    this.isAudioPlaying = isAudioPlaying;
  }

  // Rate-limited message sending
  queueMessage(message: ExtendedMessageBase) {
    this.messageQueue.push(message);
    this.processMessageQueue();
  }

  async processMessageQueue() {
    if (this.isProcessingQueue || this.messageQueue.length === 0) {
      return;
    }

    this.isProcessingQueue = true;

    while (this.messageQueue.length > 0) {
      const message = this.messageQueue.shift();
      this.sendImmediate(message!);
      
      // Wait before sending next message
      if (this.messageQueue.length > 0) {
        await this.delay(this.messageInterval);
      }
    }

    this.isProcessingQueue = false;
  }

  delay(ms: number) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  processTextMessage(data: string): void {
    if (this.closed) {
      return;
    }

    const message: TextMessage = JSON.parse(data);

    if (message.seq !== this.lastClientSequenceNumber + 1) {
      console.log(`Invalid client sequence number: ${message.seq}.`);
      this.sendDisconnect("error", "Invalid client sequence number.", {});
      return;
    }

    this.lastClientSequenceNumber = message.seq;

    if (message.serverseq && message.serverseq > this.lastServerSequenceNumber) {
      console.log(`Invalid server sequence number: ${message.serverseq}.`);
      this.sendDisconnect("error", "Invalid server sequence number.", {});
      return;
    }

    if (message.id !== this.clientSessionId) {
      console.log(`Invalid Client Session ID: ${message.id}.`);
      this.sendDisconnect("error", "Invalid ID specified.", {});
      return;
    }

    const handler = this.messageHandlerRegistry.getHandler(message.type);

    if (!handler) {
      console.log(`Cannot find a message handler for '${message.type}'.`);
      return;
    }

    // Ensure the message is a valid ClientMessage before passing
    // const clientMessage: ClientMessage = {
    //   ...message,
    //   version: message.version || "2",
    //   parameters: message.parameters || {},
    // };

     const clientMessage: any = {
      ...message,
      version: message.version || "2",
      parameters: message.parameters || {},
    };

    handler.handleMessage(clientMessage, this);
  }

  createMessage(type: string, parameters: Record<string, any>): ExtendedMessageBase {
    return {
      id: this.clientSessionId,
      version: "2",
      seq: ++this.lastServerSequenceNumber,
      clientseq: this.lastClientSequenceNumber,
      type,
      parameters,
    };
  }

  // Original send method now queues messages for rate limiting
  send(message: ExtendedMessageBase) {
    this.queueMessage(message);
  }

  // Immediate send without rate limiting (for critical messages)
  sendImmediate(message: ExtendedMessageBase) {
    if (this.closed || this.ws.readyState !== WebSocket.OPEN) {
      return;
    }

    if (message.type === "event") {
      console.log(
        `Sending an ${message.type} message: ${message.parameters.entities[0].type}.`
      );
    } else {
      console.log(`Sending a ${message.type} message.`);
    }

    this.ws.send(JSON.stringify(message));
  }

  

  // sendAudio(bytes: Uint8Array) {
  //   if (this.closed) return;

  //   // LiveKitService already sends exactly 320-byte 20ms frames.
  //   // Just forward them directly to Genesys.
  //   console.log(`Sending ${bytes.length} binary bytes (single frame).`);

  //   if (this.ws.readyState === WebSocket.OPEN) {
  //     this.ws.send(bytes, { binary: true });
  //   }
  // }

   sendAudio(bytes: Uint8Array) {
    if (this.closed) return;

    // ✅ Buffer 20ms frames from LiveKit
    this.audioBuffer.push(bytes);
    this.audioBufferSize += bytes.length;

    // ✅ Start sender loop once
    if (!this.audioSendInterval) {
      this.audioSendInterval = setInterval(() => {
        this.flushAudioBuffer();
      }, this.audioSendRate);
    }

    // ✅ Emergency flush if buffer grows too large
    if (this.audioBufferSize >= this.maxAudioBufferSize) {
      this.flushAudioBuffer();
    }
  }

  private flushAudioBuffer() {
    if (this.audioBuffer.length === 0 || this.closed) return;
    if (this.ws.readyState !== WebSocket.OPEN) return;

    // ✅ Backpressure protection
    if (this.ws.bufferedAmount > 512 * 1024) {
      console.warn("⚠️ WS backpressure, dropping audio");
      this.audioBuffer = [];
      this.audioBufferSize = 0;
      return;
    }

    const totalSize = this.audioBufferSize;
    const combined = new Uint8Array(totalSize);

    let offset = 0;
    for (const buf of this.audioBuffer) {
      combined.set(buf, offset);
      offset += buf.length;
    }

    this.audioBuffer = [];
    this.audioBufferSize = 0;

    this.sendAudioChunked(combined);
  }

  private sendAudioChunked(bytes: Uint8Array) {
    if (this.ws.readyState !== WebSocket.OPEN) return;

    if (bytes.length <= this.audioChunkSize) {
      console.log(`✅ Sending ${bytes.length} bytes`);
      this.ws.send(bytes, { binary: true });
      return;
    }

    let pos = 0;
    const sendNext = () => {
      if (pos >= bytes.length || this.closed) return;

      const end = Math.min(pos + this.audioChunkSize, bytes.length);
      const chunk = bytes.slice(pos, end);

      console.log(`✅ Sending ${chunk.length} bytes`);
      this.ws.send(chunk, { binary: true });

      pos = end;
      if (pos < bytes.length) {
        setTimeout(sendNext, 10); // smooth pacing
      }
    };

    sendNext();
  }


  // Rate-limited transcript sending

  sendTranscription(transcript: string, confidence: number, isFinal: boolean, role?: string) {
    const now = Date.now();
    
    // Store the latest transcript
    this.transcriptBuffer = { transcript, confidence, isFinal, role };

    // If it's final, send immediately
    if (isFinal) {
      this.sendTranscriptionImmediate(transcript, confidence, isFinal);
      return;
    }

    // For non-final transcripts, use debouncing
    if (this.transcriptTimer) {
      clearTimeout(this.transcriptTimer);
    }

    // Only send if enough time has passed since last transcript
    if (now - this.lastTranscriptSent >= this.transcriptMinInterval) {
      this.sendTranscriptionImmediate(transcript, confidence, isFinal, role);
    } else {
      // Schedule delayed send
      this.transcriptTimer = setTimeout(() => {
        if (this.transcriptBuffer) {
          this.sendTranscriptionImmediate(
            this.transcriptBuffer.transcript,
            this.transcriptBuffer.confidence,
            this.transcriptBuffer.isFinal,
            this.transcriptBuffer.role,
          );
        }
      }, this.transcriptMinInterval - (now - this.lastTranscriptSent));
    }
  }

  sendTranscriptionImmediate(transcript: string, confidence: number, isFinal: boolean, role?: string): void {
    const channel = this.selectedMedia?.channels[0];

    if (channel !== undefined) {
      const parameters: TranscriptEventData = {
        id: uuid(),
        channelId: role === 'user' ? 0 : 1,
        isFinal,
        text: transcript,
        confidence,
        alternatives: [
          {
            confidence,
            interpretations: [
              {
                type: "normalized",
                transcript,
              },
            ],
          },
        ],
      };
      const transcriptEvent: TranscriptEvent = {
        type: "transcript",
        data: parameters,
      };
      const message = this.createMessage("event", {
        entities: [transcriptEvent],
      });

      console.log(
        `${new Date().toISOString()}:[Session] Sending transcript: ${transcript}, confidence=${confidence}, isFinal=${isFinal}`
      );
      
      this.queueMessage(message);
      this.lastTranscriptSent = Date.now();
    } else {
      console.log(
        `${new Date().toISOString()}:[Session] Cannot send transcript: no channel available`
      );
    }
  }

  sendTurnResponse(disposition: string, text: string, confidence: number): void {
    const botTurnResponseEvent: TranscriptEvent = {
      type: "bot_turn_response",
      data: {
        id: uuid(),
        channelId: 1,
        isFinal: true,
        disposition,
        text,
        confidence,
        alternatives: [
          {
            confidence,
            interpretations: [
              {
                type: "normalized",
                transcript: text,
              },
            ],
          },
        ],
      },
    };
    const message = this.createMessage("event", {
      entities: [botTurnResponseEvent],
    });

    this.queueMessage(message);
  }

  sendBargeIn(): void {
    const bargeInEvent: TranscriptEvent = {
      type: "barge_in",
      data: {
        id: uuid(),
        channelId: 1,
        isFinal: true,
        alternatives: [],
      },
    };
    const message = this.createMessage("event", {
      entities: [bargeInEvent],
    });

    // Barge-in should be sent immediately as it's time-sensitive
    this.sendImmediate(message);
  }

  sendDisconnect(reason: string, info: string, outputVariables: Record<string, any>) {
    this.disconnecting = true;

    const disconnectParameters: ExtendedMessageBase["parameters"] = {
      reason,
      info,
      outputVariables,
    };
    const message = this.createMessage("disconnect", disconnectParameters);

    // Disconnect should be sent immediately
    this.sendImmediate(message);
  }

  sendClosed() {
    const message = this.createMessage("closed", {});
    // Close message should be sent immediately
    this.sendImmediate(message);
  }

  checkIfBotExists() {
    return Promise.resolve(true);
  }

  async processBotStart() {
    try {
      await this.initializeLiveKit();
      this.sendTurnResponse("match", "Hello! How can I help you today?", 1.0);
    } catch (error) {
      console.error("Error starting bot:", error);
      this.sendDisconnect("error", "Failed to initialize conversation", {});
    }
  }

  async initializeLiveKit() {
    this.livekitService = new LiveKitService(this.userPhoneNumber);

    this.livekitService.on("connected", () => {
      console.log("LiveKit connected successfully");
    });

    this.livekitService.on("error", (error) => {
      console.error("LiveKit error:", error);
      this.sendDisconnect("error", "Conversation service error", {});
    });

    this.livekitService.on("audio", (audioBuffer) => {
      this.sendAudio(audioBuffer);
    });

    this.livekitService.on("message", (message) => {
      this.handleLiveKitMessage(message);
    });

    this.livekitService.on("call_started", () => {
      console.log("LiveKit call started");
    });

    this.livekitService.on("transcript", (data) => {
      console.log("transcript received:", data.text);
      this.sendTranscription(
        data.text || "(empty transcription)",
        data.isFinal ? 0.98 : 0.9,
        data.isFinal || false,
        data.role
      );
    });

    this.livekitService.on("agent_response", (parsedEvent) => {
      console.log("Agent response received:", parsedEvent);
      const text = parsedEvent.text || "Agent responded.";
      this.sendTurnResponse("match", text, 1.0);
    });

    this.livekitService.on("state", (parsedEvent) => {
      console.log("State change:", parsedEvent.state);
      if (parsedEvent.state === "done") {
        console.log("Turn ended");
      }
    });

    this.livekitService.on("playback_clear_buffer", () => {
      console.log("Clearing playback buffer (interruption)");
      this.sendBargeIn();
      this.setIsAudioPlaying(false);
    });

    this.livekitService.on("call_ended", (parsedEvent) => {
      console.log("Call ended:", parsedEvent);
      this.sendDisconnect("complete", "Call ended by LiveKit", {});
    });

    this.livekitService.on("debug", (parsedEvent) => {
      console.log("Debug info:", parsedEvent);
    });

    this.livekitService.on("pong", () => {
      console.log("Pong received (latency check)");
    });

    this.livekitService.on("disconnected", () => {
      console.log("LiveKit disconnected");
      if (!this.disconnecting) {
        this.sendDisconnect("error", "LiveKit disconnected unexpectedly", {});
      }
    });

    await this.livekitService.connect();
  }

  handleLiveKitMessage(message: TextMessage): void {
    try {
      console.log("&&&&&&&&&&&&&&", JSON.stringify(message));
      if (message.type === "transcript") {
        if (message.isFinal && message.text) {
          this.sendTurnResponse(
            "match",
            message.text,
            message.confidence || 0.9
          );
        }
      } else if (message.type === "agent_response") {
        this.sendTurnResponse("match", message.text || "", message.confidence || 1.0);
      } else if (message.type === "turn_end") {
        console.log("Turn ended");
      }
    } catch (error) {
      console.error("Error handling LiveKit message:", error);
    }
  }

  processBinaryMessage(data: Uint8Array) {
    if (this.disconnecting || this.closed) {
      return;
    }
  
    if (this.isCapturingDTMF) {
      return;
    }
  
    if (this.isAudioPlaying) {
      this.sendBargeIn();
      this.setIsAudioPlaying(false);
    }
  
    if (this.livekitService && this.livekitService.getConnectionStatus()) {
      // Fixed: Use sendUserAudio for Genesys PCMU chunks
      this.sendAudioToLiveKit(data);
    }
  }
  
  // Your existing sendAudioToLiveKit (unchanged, now calls the right method)
  sendAudioToLiveKit(data: Uint8Array) {
    // Rate-limited forwarding to LiveKit
    this.livekitService?.sendUserAudio(data);
  }

  // // Rate-limited audio sending to LiveKit
  // sendAudioToLiveKit(data: Uint8Array) {
  //   // You might also want to rate limit audio to LiveKit
  //   // For now, sending directly, but you could implement similar buffering
  //   this.livekitService?.sendAudio(data);
  // }

  processDTMF(digit: string) {
    if (this.disconnecting || this.closed) {
      return;
    }

    if (this.isAudioPlaying) {
      this.sendBargeIn();
      this.setIsAudioPlaying(false);
    }

    if (!this.isCapturingDTMF) {
      this.isCapturingDTMF = true;
    }

    if (!this.dtmfService || this.dtmfService.getState() === "Complete") {
      this.dtmfService = new DTMFService()
        .on("error", (error) => {
          const message = "Error during DTMF Capture.";
          console.log(`${message}: ${error}`);
          this.sendDisconnect("error", message, {});
        })
        .on("final-digits", (digits) => {
          if (
            this.livekitService &&
            this.livekitService.getConnectionStatus()
          ) {
            this.livekitService.sendMessage({
              type: "user_message",
              text: `DTMF input: ${digits}`,
            });
          }

          this.isCapturingDTMF = false;
        });
    }

    this.dtmfService?.processDigit(digit);
  }
}