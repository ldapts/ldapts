import { promises as fs } from 'node:fs';
import * as net from 'node:net';
import * as path from 'node:path';
import { Duplex } from 'node:stream';
import * as tls from 'node:tls';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeAll, describe, expect, it, vi } from 'vite-plus/test';

import { Client, InvalidCredentialsError } from '../src/index.js';

const BIND_DN = 'cn=admin,dc=ldap,dc=local';
const BIND_PW = '1234';

const START_TLS_REQUEST = 0x77;
const START_TLS_RESPONSE = 0x78;
const BIND_REQUEST = 0x60;
const BIND_RESPONSE = 0x61;
const INVALID_CREDENTIALS = 49;
const UNAVAILABLE = 52;

const TLS_REQUIRED = 'This client requires TLS because startTLS() was called';

// The client numbers its requests from 2, so the StartTLS request is 2 and the bind after it is 3.
const BIND_MESSAGE_ID = 3;

function response(messageId: number, operation: number, resultCode: number): Buffer {
  return Buffer.from([0x30, 0x0c, 0x02, 0x01, messageId, operation, 0x07, 0x0a, 0x01, resultCode, 0x04, 0x00, 0x04, 0x00]);
}

// A successful bind response whose one byte diagnostic message is missing, so any later byte completes it.
const UNFINISHED_BIND_SUCCESS = Buffer.from([0x30, 0x0d, 0x02, 0x01, BIND_MESSAGE_ID, BIND_RESPONSE, 0x08, 0x0a, 0x01, 0x00, 0x04, 0x00, 0x04, 0x01]);

// The start of a 127 byte message, which would swallow the first responses of the next connection.
const UNFINISHED_MESSAGE = Buffer.from([0x30, 0x7f]);

describe('StartTLS', () => {
  const servers: net.Server[] = [];
  let ca: Buffer;
  let cert: Buffer;
  let key: Buffer;

  beforeAll(async () => {
    const certs = path.join(path.dirname(fileURLToPath(import.meta.url)), 'data', 'certs');
    [ca, cert, key] = await Promise.all([fs.readFile(path.join(certs, 'ca.pem')), fs.readFile(path.join(certs, 'server.pem')), fs.readFile(path.join(certs, 'server-key.pem'))]);
  });

  afterEach(() => {
    for (const server of servers.splice(0)) {
      server.close();
    }
  });

  /**
   * Starts an LDAP server that upgrades to TLS and then rejects every bind.
   * @param {Buffer} injected - Plaintext bytes sent after the StartTLS response of the first connection
   * @param {number} startTLSResult - The result code of every StartTLS response
   * @param {boolean} stallFirstHandshake - Whether the first connection never answers the TLS handshake
   * @returns The server URL, its open sockets, and the message IDs of the binds that arrived over TLS
   */
  async function startServer(injected: Buffer = Buffer.alloc(0), startTLSResult = 0, stallFirstHandshake = false): Promise<{ bindIds: number[]; sockets: net.Socket[]; url: string }> {
    const bindIds: number[] = [];
    const sockets: net.Socket[] = [];
    let remainingInjection = injected;

    const server = net.createServer((socket) => {
      sockets.push(socket);
      socket.on('error', () => {
        // The client can drop the connection at any point
      });
      socket.once('data', (request: Buffer) => {
        expect(request[5]).toBe(START_TLS_REQUEST);
        socket.write(Buffer.concat([response(request[4]!, START_TLS_RESPONSE, startTLSResult), remainingInjection]));
        remainingInjection = Buffer.alloc(0);

        if (startTLSResult !== 0 || (stallFirstHandshake && sockets.length === 1)) {
          return;
        }

        const secureSocket = new tls.TLSSocket(socket, { isServer: true, cert, key });
        secureSocket.on('error', () => {
          // The client can drop the connection at any point
        });
        secureSocket.on('data', (secureRequest: Buffer) => {
          if (secureRequest[5] === BIND_REQUEST) {
            bindIds.push(secureRequest[4]!);
            secureSocket.write(response(secureRequest[4]!, BIND_RESPONSE, INVALID_CREDENTIALS));
          }
        });
      });
    });
    servers.push(server);

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });

    return { bindIds, sockets, url: `ldap://127.0.0.1:${(server.address() as net.AddressInfo).port}` };
  }

  it('should use the server answer when nothing was added before the upgrade', async () => {
    const { bindIds, url } = await startServer();
    const client = new Client({ url });

    await client.startTLS({ ca, servername: 'localhost', rejectUnauthorized: true });
    await expect(client.bind(BIND_DN, BIND_PW)).rejects.toBeInstanceOf(InvalidCredentialsError);

    expect(bindIds).toStrictEqual([BIND_MESSAGE_ID]);
    await client.unbind();
  });

  it('should reject the upgrade when an unfinished message was received before TLS', async () => {
    const { bindIds, url } = await startServer(UNFINISHED_BIND_SUCCESS);
    const client = new Client({ url });

    await expect(
      (async () => {
        await client.startTLS({ ca, servername: 'localhost', rejectUnauthorized: true });
        await client.bind(BIND_DN, BIND_PW);
      })(),
    ).rejects.toThrow('Unexpected data received before the TLS upgrade');

    expect(client.isConnected).toBe(false);
    expect(bindIds).toStrictEqual([]);
  });

  it('should not carry an unfinished message over to the next connection', async () => {
    const { url } = await startServer(UNFINISHED_MESSAGE);
    const client = new Client({ url, timeout: 2000 });

    await expect(client.startTLS({ ca, servername: 'localhost', rejectUnauthorized: true })).rejects.toThrow('Unexpected data received before the TLS upgrade');

    await client.startTLS({ ca, servername: 'localhost', rejectUnauthorized: true });
    await expect(client.bind(BIND_DN, BIND_PW)).rejects.toBeInstanceOf(InvalidCredentialsError);
    await client.unbind();
  });

  describe('server identity', () => {
    it.each([
      ['a host name', 'localhost', 'localhost'],
      ['a host name with a trailing dot', 'localhost.', 'localhost'],
      ['an IPv4 address', '127.0.0.1', '127.0.0.1'],
      ['an IPv6 address', '[::1]', '::1'],
    ])('should check the certificate against %s from the url', async (_type, urlHost, checkedHost) => {
      const { url } = await startServer();
      const { port } = new URL(url);
      const checkServerIdentity = vi.fn<typeof tls.checkServerIdentity>();
      const client = new Client({
        url: `ldap://${urlHost}:${port}`,
        createConnection: () => net.connect(Number(port), '127.0.0.1'),
      });

      await client.startTLS({ ca, checkServerIdentity, rejectUnauthorized: true });

      expect(checkServerIdentity).toHaveBeenCalledWith(checkedHost, expect.anything());
      await client.unbind();
    });

    it('should reject a certificate that does not include the IP address', async () => {
      const { url } = await startServer();
      const client = new Client({ url });

      await expect(client.startTLS({ ca, rejectUnauthorized: true })).rejects.toThrow("IP: 127.0.0.1 is not in the cert's list");
    });

    it('should not change the options that were passed in', async () => {
      const { url } = await startServer();
      const client = new Client({ url: url.replace('127.0.0.1', 'localhost') });
      const options: tls.ConnectionOptions = { ca, rejectUnauthorized: true };

      await client.startTLS(options);

      expect(options).toStrictEqual({ ca, rejectUnauthorized: true });
      await client.unbind();
    });
  });

  describe('after startTLS() was called', () => {
    it('should reject requests when the connection closes until startTLS() is called again', async () => {
      const { bindIds, sockets, url } = await startServer();
      const client = new Client({ url });

      await client.startTLS({ ca, servername: 'localhost', rejectUnauthorized: true });
      const unanswered = client.exop('1.2.3');
      sockets[0]!.destroy();

      await expect(unanswered).rejects.toThrow('Connection closed before message response was received');
      expect(client.isConnected).toBe(false);
      await expect(client.bind(BIND_DN, BIND_PW)).rejects.toThrow(TLS_REQUIRED);
      await expect(client.search(BIND_DN)).rejects.toThrow(TLS_REQUIRED);
      expect(sockets).toHaveLength(1);

      await client.startTLS({ ca, servername: 'localhost', rejectUnauthorized: true });
      await expect(client.bind(BIND_DN, BIND_PW)).rejects.toBeInstanceOf(InvalidCredentialsError);
      expect(bindIds).toHaveLength(1);
      await client.unbind();
    });

    it('should reject requests after unbind()', async () => {
      const { sockets, url } = await startServer();
      const client = new Client({ url });

      await client.startTLS({ ca, servername: 'localhost', rejectUnauthorized: true });
      await client.unbind();

      await expect(client.bind(BIND_DN, BIND_PW)).rejects.toThrow(TLS_REQUIRED);
      expect(sockets).toHaveLength(1);
    });

    it('should reject requests during the upgrade', async () => {
      const { url } = await startServer();
      const client = new Client({ url });

      const upgrade = client.startTLS({ ca, servername: 'localhost', rejectUnauthorized: true });
      await expect(client.bind(BIND_DN, BIND_PW)).rejects.toThrow(TLS_REQUIRED);

      await upgrade;
      await expect(client.bind(BIND_DN, BIND_PW)).rejects.toBeInstanceOf(InvalidCredentialsError);
      await client.unbind();
    });

    it('should reject the upgrade when unbind() is called during the TLS handshake', async () => {
      const { url } = await startServer();
      let unbound: Promise<void> | undefined;
      const client: Client = new Client({
        url,
        createSecureConnection: ((options: tls.ConnectionOptions) => {
          const secureSocket = tls.connect(options);
          unbound = client.unbind();
          return secureSocket;
        }) as typeof tls.connect,
      });

      await expect(client.startTLS({ ca, servername: 'localhost', rejectUnauthorized: true })).rejects.toThrow('Connection closed before the TLS upgrade finished');
      await unbound;

      expect(client.isConnected).toBe(false);
    });

    it('should reject requests when unbind() is called as the TLS handshake completes', async () => {
      const { sockets, url } = await startServer();
      const client: Client = new Client({
        url,
        createSecureConnection: ((options: tls.ConnectionOptions) => {
          const secureSocket = tls.connect(options);
          secureSocket.once('secureConnect', () => {
            void client.unbind();
          });
          return secureSocket;
        }) as typeof tls.connect,
      });

      await expect(client.startTLS({ ca, servername: 'localhost', rejectUnauthorized: true })).rejects.toThrow('Connection closed before the TLS upgrade finished');

      await expect(client.bind(BIND_DN, BIND_PW)).rejects.toThrow(TLS_REQUIRED);
      expect(sockets).toHaveLength(1);
    });

    it.each([
      ['as the StartTLS response arrives', 1],
      ['during the TLS handshake', 2],
    ])('should reject the upgrade when the connection closes %s', async (_when, closeOnChunk) => {
      const { sockets, url } = await startServer();
      const client = new Client({
        url,
        createConnection: ((port: number, host: string) => {
          const socket = net.connect(port, host);
          const transport = new Duplex({
            read(): void {
              // Data is pushed as it arrives
            },
            write(chunk: Buffer, _encoding, callback): void {
              socket.write(chunk, callback);
            },
            destroy(error, callback): void {
              socket.destroy();
              callback(error);
            },
          });
          let chunks = 0;
          socket.on('connect', () => transport.emit('connect'));
          socket.on('error', () => {
            // The transport is closed on purpose
          });
          socket.on('data', (chunk: Buffer) => {
            chunks += 1;
            transport.push(chunk);
            if (chunks === closeOnChunk) {
              transport.destroy();
            }
          });
          return transport;
        }) as unknown as typeof net.connect,
      });

      await expect(client.startTLS({ ca, servername: 'localhost', rejectUnauthorized: true })).rejects.toThrow('Connection closed');

      await expect(client.bind(BIND_DN, BIND_PW)).rejects.toThrow(TLS_REQUIRED);
      expect(sockets).toHaveLength(1);
    });

    it('should reject requests after a request times out', async () => {
      const { sockets, url } = await startServer();
      const client = new Client({ url, timeout: 200 });

      await client.startTLS({ ca, servername: 'localhost', rejectUnauthorized: true });
      await expect(client.exop('1.2.3')).rejects.toThrow('Operation timed out');

      expect(client.isConnected).toBe(false);
      await expect(client.bind(BIND_DN, BIND_PW)).rejects.toThrow(TLS_REQUIRED);
      expect(sockets).toHaveLength(1);
    });

    it('should keep a new connection open while an earlier unbind() finishes', async () => {
      const { url } = await startServer();
      const client = new Client({ url });

      await client.startTLS({ ca, servername: 'localhost', rejectUnauthorized: true });
      // @ts-expect-error - private field
      const firstSocket = client.socket!;
      const unbound = client.unbind();
      await new Promise((resolve) => {
        firstSocket.once('close', resolve);
      });
      const upgrade = client.startTLS({ ca, servername: 'localhost', rejectUnauthorized: true });
      await unbound;

      await upgrade;
      await expect(client.bind(BIND_DN, BIND_PW)).rejects.toBeInstanceOf(InvalidCredentialsError);
      await client.unbind();
    });

    it('should close the connection when the TLS handshake fails', async () => {
      const { sockets, url } = await startServer();
      const client = new Client({ url });

      await expect(client.startTLS({ servername: 'localhost', rejectUnauthorized: true })).rejects.toThrow('certificate');

      expect(client.isConnected).toBe(false);
      await expect(client.bind(BIND_DN, BIND_PW)).rejects.toThrow(TLS_REQUIRED);
      expect(sockets).toHaveLength(1);
    });

    it('should close the connection when the server refuses StartTLS', async () => {
      const { sockets, url } = await startServer(undefined, UNAVAILABLE);
      const client = new Client({ url });

      await expect(client.startTLS()).rejects.toThrow('0x34');

      expect(client.isConnected).toBe(false);
      await expect(client.bind(BIND_DN, BIND_PW)).rejects.toThrow(TLS_REQUIRED);
      expect(sockets).toHaveLength(1);
    });

    it('should time out a TLS handshake that never finishes', async () => {
      const { sockets, url } = await startServer(undefined, undefined, true);
      const client = new Client({ url, connectTimeout: 200 });

      await expect(client.startTLS({ ca, servername: 'localhost', rejectUnauthorized: true })).rejects.toThrow('Connection timeout');

      expect(client.isConnected).toBe(false);
      await expect(client.bind(BIND_DN, BIND_PW)).rejects.toThrow(TLS_REQUIRED);
      expect(sockets).toHaveLength(1);

      await client.startTLS({ ca, servername: 'localhost', rejectUnauthorized: true });
      await expect(client.bind(BIND_DN, BIND_PW)).rejects.toBeInstanceOf(InvalidCredentialsError);
      await client.unbind();
    });

    it('should reject startTLS() while another call is running, and finish the first one', async () => {
      const { sockets, url } = await startServer();
      const client = new Client({ url });

      const upgrade = client.startTLS({ ca, servername: 'localhost', rejectUnauthorized: true });
      await expect(client.startTLS({ ca })).rejects.toThrow('startTLS() is already in progress');

      await upgrade;
      await expect(client.bind(BIND_DN, BIND_PW)).rejects.toBeInstanceOf(InvalidCredentialsError);
      expect(sockets).toHaveLength(1);
      await client.unbind();
    });

    it('should allow a new startTLS() right after unbind() stops a stuck one', async () => {
      const { sockets, url } = await startServer(undefined, undefined, true);
      const client = new Client({ url });

      const stuck = Promise.allSettled([client.startTLS({ ca, servername: 'localhost', rejectUnauthorized: true })]);
      await vi.waitFor(() => {
        // Larger than the StartTLS request alone, so the TLS handshake has started
        expect(sockets[0]?.bytesRead).toBeGreaterThan(100);
      });
      await client.unbind();
      await client.startTLS({ ca, servername: 'localhost', rejectUnauthorized: true });

      expect(await stuck).toMatchObject([{ status: 'rejected' }]);
      await expect(client.bind(BIND_DN, BIND_PW)).rejects.toBeInstanceOf(InvalidCredentialsError);
      await client.unbind();
    });

    it('should share one connection when bind() was called just before startTLS()', async () => {
      const { sockets, url } = await startServer();
      const client = new Client({ url });

      const [bind, upgrade] = await Promise.allSettled([client.bind(BIND_DN, BIND_PW), client.startTLS({ ca, servername: 'localhost', rejectUnauthorized: true })]);

      expect(bind).toMatchObject({ status: 'rejected', reason: { message: expect.stringContaining(TLS_REQUIRED) as string } });
      expect(upgrade.status).toBe('fulfilled');
      expect(sockets).toHaveLength(1);
      await client.unbind();
    });

    it('should not let a stopped startTLS() close the connection of a newer one', async () => {
      const { url } = await startServer();
      const port = Number(new URL(url).port);
      const openSockets = await Promise.all(
        [1, 2].map(async () => {
          const socket = net.connect(port, '127.0.0.1');
          await new Promise((resolve) => {
            socket.once('connect', resolve);
          });
          return socket;
        }),
      );
      const client = new Client({ url, createConnection: () => openSockets.shift()! });

      const stopped = client.startTLS({ ca, servername: 'localhost', rejectUnauthorized: true });
      const unbound = client.unbind();
      const upgrade = client.startTLS({ ca, servername: 'localhost', rejectUnauthorized: true });

      await expect(stopped).rejects.toThrow('Connection closed');
      await unbound;
      await upgrade;
      await expect(client.bind(BIND_DN, BIND_PW)).rejects.toBeInstanceOf(InvalidCredentialsError);
      await client.unbind();
    });

    it('should not let the timer of a closed connection attempt close the next connection', async () => {
      const { url } = await startServer();
      const firstSocket = Object.assign(new net.Socket(), { connecting: true });
      let calls = 0;
      const client = new Client({
        url,
        connectTimeout: 200,
        createConnection: ((port: number, host: string) => {
          calls += 1;
          return calls === 1 ? firstSocket : net.connect(port, host);
        }) as typeof net.connect,
      });

      const closed = client.startTLS({ ca, servername: 'localhost', rejectUnauthorized: true });
      firstSocket.destroy();
      await expect(closed).rejects.toThrow('Connection closed before it was established');

      await client.startTLS({ ca, servername: 'localhost', rejectUnauthorized: true });
      await new Promise((resolve) => {
        setTimeout(resolve, 300);
      });
      expect(client.isConnected).toBe(true);
      await client.unbind();
    });

    it('should reject the upgrade when unbind() is called before the connection opens', async () => {
      const { url } = await startServer();
      const client = new Client({ url });

      const upgrade = client.startTLS({ ca, servername: 'localhost', rejectUnauthorized: true });
      await client.unbind();

      await expect(upgrade).rejects.toThrow('Connection closed before it was established');
    });
  });
});
