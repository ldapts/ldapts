import { promises as fs } from 'node:fs';
import * as net from 'node:net';
import * as path from 'node:path';
import * as tls from 'node:tls';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeAll, describe, expect, it } from 'vite-plus/test';

import { Client, InvalidCredentialsError } from '../src/index.js';

const BIND_DN = 'cn=admin,dc=ldap,dc=local';
const BIND_PW = '1234';

const START_TLS_REQUEST = 0x77;
const START_TLS_RESPONSE = 0x78;
const BIND_REQUEST = 0x60;
const BIND_RESPONSE = 0x61;
const INVALID_CREDENTIALS = 49;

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
   * @returns The server URL and the message IDs of the binds that arrived over TLS
   */
  async function startServer(injected: Buffer = Buffer.alloc(0)): Promise<{ bindIds: number[]; url: string }> {
    const bindIds: number[] = [];
    let remainingInjection = injected;

    const server = net.createServer((socket) => {
      socket.on('error', () => {
        // The client can drop the connection at any point
      });
      socket.once('data', (request: Buffer) => {
        expect(request[5]).toBe(START_TLS_REQUEST);
        socket.write(Buffer.concat([response(request[4]!, START_TLS_RESPONSE, 0), remainingInjection]));
        remainingInjection = Buffer.alloc(0);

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

    return { bindIds, url: `ldap://127.0.0.1:${(server.address() as net.AddressInfo).port}` };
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
});
