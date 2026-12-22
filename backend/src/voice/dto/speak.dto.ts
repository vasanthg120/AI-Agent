import { IsIn, IsNotEmpty, IsString, MaxLength } from 'class-validator';
import { VOICE_LANGUAGE_CODES } from './voice-languages';

// No voice/speaker field on purpose: which voice speaks is the caller's
// Voice & Accent configuration (voice/voice-config.service.ts), applied
// server-side. A client-supplied provider voice would bypass it.
export class SpeakDto {
  @IsString()
  @IsNotEmpty()
  // Raw reply text, markdown included: python-agent cleans it into speech
  // and cuts that to what one TTS call takes (tts/speakable.py).
  @MaxLength(20000)
  text: string;

  @IsString()
  @IsIn(VOICE_LANGUAGE_CODES)
  languageCode: string;
}
