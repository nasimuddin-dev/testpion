/**
 * OTLP over gRPC for the trace receiver (otel-receiver.ts): the one method of the collector's TraceService, on this
 * computer only. The request is the same protobuf message OTLP/HTTP carries, so it is read by the same bounded decoder.
 */
import { ApsError } from '../../errors.js';
import { grpcJs } from '../../protocols/grpc/grpc-libs.js';

const PATH = '/opentelemetry.proto.collector.trace.v1.TraceService/Export';

/** `take` reads one export and throws to refuse it (its message goes back to the exporter). */
export async function startOtlpGrpc(o: { port: number; maxBytes: number; take(body: Buffer): void }): Promise<{ port: number; close(): Promise<void> }> {
  const grpc = grpcJs();
  const server = new grpc.Server({ 'grpc.max_receive_message_length': o.maxBytes });
  const raw = (b: Buffer) => b;
  server.addService(
    { Export: { path: PATH, requestStream: false, responseStream: false, requestSerialize: raw, requestDeserialize: raw, responseSerialize: raw, responseDeserialize: raw } },
    {
      Export: (call: { request: Buffer }, done: (e: { code: number; message: string } | null, answer?: Buffer) => void) => {
        try {
          o.take(call.request);
          // an empty ExportTraceServiceResponse: everything was taken
          done(null, Buffer.alloc(0));
        } catch (e) {
          done({ code: e instanceof ReceiverFull ? grpc.status.RESOURCE_EXHAUSTED : grpc.status.INVALID_ARGUMENT, message: (e as Error).message });
        }
      },
    },
  );
  const port = await new Promise<number>((resolve, reject) =>
    server.bindAsync(`127.0.0.1:${o.port}`, grpc.ServerCredentials.createInsecure(), (e, p) =>
      e ? reject(new ApsError('ConfigurationError', `The gRPC receiver could not start on port ${o.port}: ${e.message}`, { suggestions: ['Choose another port, or 0 for a free one.'] })) : resolve(p),
    ),
  );
  return {
    port,
    close: async () => server.forceShutdown(),
  };
}

/** The receiver holds all it may: said to the exporter as "resource exhausted", not as a bad request. */
export class ReceiverFull extends Error {}
