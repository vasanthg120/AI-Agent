import { IsString, MaxLength, MinLength } from 'class-validator';

/** The POS API address and an API key from the POS's own settings. Used by both Test and Connect. */
export class ConnectPantherasPosDto {
  @IsString()
  @MinLength(8)
  @MaxLength(300)
  baseUrl: string;

  @IsString()
  @MinLength(10)
  @MaxLength(500)
  apiKey: string;
}
