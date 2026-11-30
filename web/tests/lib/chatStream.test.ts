import { describe, it, expect } from 'vitest';
import { http, HttpResponse } from 'msw';
import { server } from '../msw/server.js';
import { streamChat, type ChatServerEvent } from '../../src/lib/chatStream.js';
import { ApiCallError } from '../../src/lib/api.js';

const target = { owner: 'acme', repo: 'widgets', number: 7 };
const URL = '/api/pulls/:owner/:repo/:number/chat';
const enc = new TextEncoder();

function sseResponse(chunks: string[]) {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) controller.enqueue(enc.encode(c));
      controller.close();
    },
  });
  return new HttpResponse(stream, { headers: { 'content-type': 'text/event-stream' } });
}

async function collect(chunks: string[]) {
  server.use(http.post(URL, () => sseResponse(chunks)));
  const events: ChatServerEvent[] = [];
  await streamChat(target, { message: 'hi' }, (e) => events.push(e));
  return events;
}

describe('streamChat', () => {
  it('parses events split across chunks', async () => {
    const events = await collect([
      'event: session\ndata: {"sessionId":"s1","head',
      'Sha":"abc"}\n\nevent: delta\nda',
      'ta: {"text":"Hel"}\n\nevent: done\ndata: {"text":"Hello","costUsd":null}\n',
      '\n',
    ]);
    expect(events).toEqual([
      { event: 'session', sessionId: 's1', headSha: 'abc' },
      { event: 'delta', text: 'Hel' },
      { event: 'done', text: 'Hello', costUsd: null },
    ]);
  });

  it('ignores ping comments', async () => {
    const events = await collect([
      ': ping\n\n',
      'event: delta\ndata: {"text":"a"}\n\n',
      ': ping\n\n',
      'event: done\ndata: {"text":"a","costUsd":0.01}\n\n',
    ]);
    expect(events.map((e) => e.event)).toEqual(['delta', 'done']);
  });

  it('rejects ApiCallError with server code on 400', async () => {
    server.use(http.post(URL, () => HttpResponse.json({ code: 'BAD_PARAMS', message: 'message must be a non-empty string' }, { status: 400 })));
    const onEvent = () => {};
    const err = await streamChat(target, { message: '' }, onEvent).catch((e) => e);
    expect(err).toBeInstanceOf(ApiCallError);
    expect(err).toMatchObject({ code: 'BAD_PARAMS', status: 400, message: 'message must be a non-empty string' });
  });

  it("stream that ends without done/error emits error {code:'STREAM_CLOSED'}", async () => {
    const events = await collect(['event: delta\ndata: {"text":"a"}\n\n']);
    expect(events).toEqual([
      { event: 'delta', text: 'a' },
      { event: 'error', code: 'STREAM_CLOSED', message: 'Connection to the server closed before the reply finished.' },
    ]);
  });

  it('abort signal stops reading without emitting error', async () => {
    server.use(
      http.post(URL, () => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(enc.encode('event: delta\ndata: {"text":"a"}\n\n'));
          },
        });
        return new HttpResponse(stream, { headers: { 'content-type': 'text/event-stream' } });
      }),
    );
    const ac = new AbortController();
    const events: ChatServerEvent[] = [];
    await streamChat(target, { message: 'hi' }, (e) => {
      events.push(e);
      ac.abort();
    }, ac.signal);
    expect(events).toEqual([{ event: 'delta', text: 'a' }]);
  });
});
