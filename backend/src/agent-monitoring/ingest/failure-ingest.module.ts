import { Injectable, Module, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { InjectConnection } from '@nestjs/mongoose';
import { Connection } from 'mongoose';
import { FailureCaptureInterceptor } from './failure-capture.interceptor';
import { configureFailureReporter, flushFailures, reportFailure } from './failure-reporter';

/** Gives the failure reporter its database and watches that connection. */
@Injectable()
export class FailureIngestWiring implements OnModuleInit, OnModuleDestroy {
  private readonly onError = (err: unknown) => this.databaseFailure(err, 'connection_error');
  private readonly onDisconnected = () =>
    this.databaseFailure(new Error('The database connection was lost.'), 'disconnected');
  private readonly onReconnected = () => void flushFailures();

  constructor(@InjectConnection() private readonly connection: Connection) {}

  onModuleInit() {
    configureFailureReporter({
      collection: (name) => (this.connection.readyState === 1 && this.connection.db ? this.connection.db.collection(name) : null),
    });
    this.connection.on('error', this.onError);
    this.connection.on('disconnected', this.onDisconnected);
    this.connection.on('reconnected', this.onReconnected);
  }

  // Before Mongoose closes its connection (onApplicationShutdown), so a normal
  // shutdown isn't recorded as losing the database.
  onModuleDestroy() {
    this.connection.off('error', this.onError);
    this.connection.off('disconnected', this.onDisconnected);
    this.connection.off('reconnected', this.onReconnected);
    configureFailureReporter(null);
  }

  private databaseFailure(err: unknown, errorCode: string) {
    reportFailure(err, { source: 'database', category: 'database', forceCategory: true, errorCode });
  }
}

@Module({
  providers: [FailureIngestWiring, { provide: APP_INTERCEPTOR, useClass: FailureCaptureInterceptor }],
})
export class FailureIngestModule {}
