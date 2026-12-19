import { errorCodes, type FastifyInstance } from 'fastify';

type HttpError = Error & { statusCode?: number };

/**
 * Lets a request with no Content-Type and an empty chunked body reach its route
 * (#525): Cloudflare Tunnel sends bodiless POSTs so. Other bodies keep the 415.
 */
export function acceptEmptyChunkedBody(app: FastifyInstance): void {
  app.addContentTypeParser('*', (req, payload, done) => {
    // With no parser, an unknown route got the 404 handler, not a 415: keep it.
    if (req.is404) return done(null, undefined);
    const unsupported = () => new errorCodes.FST_ERR_CTP_INVALID_MEDIA_TYPE();
    // Only a chunked body with no type can be empty; refuse the rest unread.
    const { 'content-type': type, 'transfer-encoding': chunked } = req.headers;
    if (type !== undefined || chunked === undefined) return done(unsupported());
    let settled = false;
    const finish = (err: HttpError | null) => {
      if (settled) return;
      settled = true;
      payload.removeListener('data', onData);
      payload.removeListener('end', onEnd);
      done(err, undefined);
    };
    const onData = (chunk: Buffer | string) => { if (chunk.length > 0) finish(unsupported()); };
    const onEnd = () => finish(null);
    payload.on('data', onData);
    payload.on('end', onEnd);
    // As Fastify's own body reader does: a broken or aborted body is a 400.
    payload.on('error', (err: HttpError) => {
      if (!(typeof err.statusCode === 'number' && err.statusCode >= 400)) err.statusCode = 400;
      finish(err);
    });
    // @fastify/compress hands over a paused stream; 'data' alone won't start it.
    payload.resume();
  });
}
