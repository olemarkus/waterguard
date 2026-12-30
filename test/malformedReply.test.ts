import dgram from 'node:dgram';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import {
  afterEach, beforeEach, describe, expect, it, vi,
} from 'vitest';
import { closeAllBacnetClients, getBacnetClient, setBacnetLogger } from '../lib/bacnetClient';
import { readProperty } from '../lib/bacnetRead';
import { ObjectTypeId, PropertyId } from '../lib/linkboxObjects';

// These tests run the real bacstack decoder over loopback UDP: the failure sits
// between the socket and the read callback, which the in-memory fakes bypass.
const HOST = '127.0.0.1';
const DEVICE = { type: ObjectTypeId.DEVICE, instance: 1001 };
const DEVICE_OBJECT_ID = [0x0c, 0x02, 0x00, 0x03, 0xe9];
const COMPLEX_ACK = 0x30;
const READ_PROPERTY = 0x0c;
const ERROR = 0x50;
// A ReadProperty request ends with invoke id, service, object id and property id.
const REQUEST_TAIL_LENGTH = 1 + 1 + 5 + 2;

function frame(...apdu: number[]): Buffer {
  const length = 6 + apdu.length;
  return Buffer.from([0x81, 0x0a, length >> 8, length & 0xff, 0x01, 0x00, ...apdu]);
}

function invokeIdOf(request: Buffer): number {
  return request[request.length - REQUEST_TAIL_LENGTH];
}

/** The result list of a ReadPropertyMultiple reply, where a ReadProperty reply
 *  carries a property id: decoding it reads a zero-length integer. */
function mismatchedAck(invokeId: number): Buffer {
  return frame(COMPLEX_ACK, invokeId, READ_PROPERTY, ...DEVICE_OBJECT_ID, 0x1e, 0x29, 0x55, 0x4e, 0x21, 0x01, 0x4f, 0x1f);
}

function vendorIdAck(invokeId: number): Buffer {
  return frame(COMPLEX_ACK, invokeId, READ_PROPERTY, ...DEVICE_OBJECT_ID, 0x19, 0x78, 0x3e, 0x22, 0x05, 0xc8, 0x3f);
}

describe('replies that cannot be decoded', () => {
  let server: dgram.Socket;
  let port: number;
  let replies: Array<(invokeId: number) => Buffer[]>;
  const logger = { error: vi.fn(), info: vi.fn() };

  beforeEach(async () => {
    replies = [];
    server = dgram.createSocket('udp4');
    server.on('message', (request, peer) => {
      for (const reply of replies.shift()?.(invokeIdOf(request)) ?? []) server.send(reply, peer.port, peer.address);
    });
    server.bind(0, HOST);
    await once(server, 'listening');
    port = (server.address() as AddressInfo).port;
    setBacnetLogger(logger as never);
  });

  afterEach(() => {
    closeAllBacnetClients();
    server.close();
  });

  const readVendorId = () => readProperty(getBacnetClient(port), HOST, DEVICE, PropertyId.VENDOR_IDENTIFIER);

  it('rejects the read at once and keeps the client usable', async () => {
    replies.push((id) => [mismatchedAck(id)], (id) => [vendorIdAck(id)]);
    await expect(readVendorId()).rejects.toThrow(/out of range/);
    expect((await readVendorId()).values[0].value).toBe(1480);
  });

  it('logs a malformed error packet and still accepts the valid reply after it', async () => {
    // The error class is an enumerated value of length zero.
    replies.push((id) => [frame(ERROR, id, READ_PROPERTY, 0x90), vendorIdAck(id)]);
    expect((await readVendorId()).values[0].value).toBe(1480);
    expect(logger.error).toHaveBeenCalledWith(
      'bacnet.client.error',
      expect.any(String),
      expect.any(RangeError),
      expect.objectContaining({ port }),
    );
  });
});
