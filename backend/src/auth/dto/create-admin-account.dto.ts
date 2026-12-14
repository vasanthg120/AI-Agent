import { IsEmail, IsIn, IsOptional, IsString, MinLength } from 'class-validator';

export class CreateAdminAccountDto {
  @IsEmail()
  email: string;

  @IsString()
  @MinLength(8)
  password: string;

  @IsString()
  @MinLength(1)
  name: string;

  @IsOptional()
  @IsIn(['super_admin', 'support_admin'])
  role?: 'super_admin' | 'support_admin';
}

export class SetAdminRoleDto {
  @IsIn(['super_admin', 'support_admin'])
  role: 'super_admin' | 'support_admin';
}
