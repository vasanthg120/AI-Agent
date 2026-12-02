import { IsBoolean, IsIn, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';

export const COACH_LANGUAGES = ['en', 'hi', 'ta', 'te', 'kn', 'ml', 'bn', 'mr', 'gu', 'pa', 'od'] as const;

export class AskAboutCallDto {
  @IsString()
  @MinLength(1)
  @MaxLength(2000)
  question: string;

  // Asked by voice: the coach keeps what it says aloud short and conversational.
  @IsOptional()
  @IsBoolean()
  byVoice?: boolean;

  // The language picked for the AI Coach: the reply is written (and spoken) in it.
  @IsOptional()
  @IsIn(COACH_LANGUAGES as unknown as string[])
  language?: string;
}

// "Coach me": the opening coaching on a call, in the language picked in the AI Coach panel.
export class StartCoachingDto {
  @IsOptional()
  @IsIn(COACH_LANGUAGES as unknown as string[])
  language?: string;
}
