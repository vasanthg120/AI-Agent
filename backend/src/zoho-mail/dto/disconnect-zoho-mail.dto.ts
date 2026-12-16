import { IsEmail, IsOptional } from 'class-validator';

export class DisconnectZohoMailDto {
  /** Which connected mailbox to disconnect; omitted = the caller's active one. */
  @IsOptional()
  @IsEmail()
  email?: string;
}
