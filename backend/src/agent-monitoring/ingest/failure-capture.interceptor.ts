// The HTTP error boundary. It observes and passes the error on: the status, the
// exception filters and the message a person sees are as before. The one change
// is that a credential inside an error message is removed from the response.

import { CallHandler, ExecutionContext, HttpException, Injectable, NestInterceptor } from '@nestjs/common';
import { Observable, throwError } from 'rxjs';
import { catchError } from 'rxjs/operators';
import { forClientBody } from '../../common/security/redact';
import { reportFailure } from './failure-reporter';

/* eslint-disable @typescript-eslint/no-explicit-any */

/** A request that was refused or was wrong is not a service failure. */
function isServiceFailure(error: any): boolean {
  if (error instanceof HttpException) return error.getStatus() >= 500;
  const status = error?.status ?? error?.statusCode;
  if (typeof status === 'number' && status < 500) return false;
  // CloudError: its own filter answers 4xx for everything but these two.
  if (error?.name === 'CloudError') return error.kind === 'unavailable';
  return true;
}

function withoutCredentials(error: unknown): unknown {
  if (!(error instanceof HttpException)) return error;
  const body = error.getResponse();
  const cleaned = forClientBody(body);
  if (cleaned === body) return error;
  return new HttpException(cleaned as string | Record<string, unknown>, error.getStatus());
}

@Injectable()
export class FailureCaptureInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http') return next.handle();
    return next.handle().pipe(
      catchError((error) => {
        try {
          if (isServiceFailure(error)) {
            // The organization comes from the verified token, never the request body or query.
            const user = context.switchToHttp().getRequest()?.user;
            reportFailure(error, {
              source: `http:${context.getClass().name}.${context.getHandler().name}`,
              category: 'internal',
              organizationId: user?.organizationId,
              userId: user?.organizationId ? user?.sub : undefined,
            });
          }
          return throwError(() => withoutCredentials(error));
        } catch {
          return throwError(() => error);
        }
      }),
    );
  }
}
