// A gRPC mock: every method of the proto files answered with fake, correctly typed data, on localhost.
import { Client, credentials, Metadata } from '@grpc/grpc-js';
import { afterEach, describe, expect, it } from 'vitest';
import { executeGrpc, startGrpcMockServer, type GrpcMockServer, type ProtoFile } from '../../packages/core/src/index.js';

const COMMON: ProtoFile = {
  name: 'vet/v1/common.proto',
  text: `syntax = "proto3";
package vet.v1;
import "google/protobuf/timestamp.proto";
enum Species { SPECIES_UNSPECIFIED = 0; CAT = 1; DOG = 2; }
message Owner { string email = 1; string phone = 2; }
message Pet { int64 id = 1; string name = 2; Species species = 3; google.protobuf.Timestamp born = 4; repeated string tags = 5; Owner owner = 6; map<string, string> labels = 7; oneof chip { string chip_id = 8; bool no_chip = 9; } Pet mother = 10; }`,
};
const SERVICE: ProtoFile = {
  name: 'vet/v1/pets.proto',
  text: `syntax = "proto3";
package vet.v1;
import "vet/v1/common.proto";
message GetPetRequest { int64 id = 1; string name = 2; }
message ListPetsRequest { int32 count = 1; }
message CreatePetsResponse { int32 created = 1; }
service PetService {
  rpc GetPet(GetPetRequest) returns (Pet);
  rpc ListPets(ListPetsRequest) returns (stream Pet);
  rpc CreatePets(stream Pet) returns (CreatePetsResponse);
  rpc Echo(stream Pet) returns (stream Pet);
}`,
};
const FILES = [SERVICE, COMMON];

let mock: GrpcMockServer | undefined;
afterEach(async () => {
  await mock?.close();
  mock = undefined;
});

const call = (method: string, message: unknown, metadata: Array<{ key: string; value: string }> = []) =>
  executeGrpc({ target: mock!.address, method, protoFiles: FILES, message: JSON.stringify(message), metadata, timeoutMs: 5000 });

describe('fake data for every method', () => {
  it('a unary call: every field typed, the same answer twice, the request’s own values kept', async () => {
    mock = await startGrpcMockServer(FILES);
    expect(mock.address).toMatch(/^127\.0\.0\.1:\d+$/);
    expect(mock.methods.map((m) => m.name)).toEqual(['vet.v1.PetService/GetPet', 'vet.v1.PetService/ListPets', 'vet.v1.PetService/CreatePets', 'vet.v1.PetService/Echo']);
    const a = await call('vet.v1.PetService/GetPet', { id: '7' });
    expect(a.code).toBe(0);
    const pet = a.response as Record<string, any>;
    expect(pet.id).toBe('7'); // the id asked for
    expect(typeof pet.name).toBe('string');
    expect(pet.name.length).toBeGreaterThan(3);
    expect(['CAT', 'DOG']).toContain(pet.species); // never the unspecified zero value
    expect(pet.born.seconds).toMatch(/^\d+$/);
    expect(pet.tags).toHaveLength(2);
    expect(pet.owner.email).toMatch(/@example\.com$/);
    expect(pet.owner.phone).toMatch(/^\+1-555-\d{4}$/);
    expect(Object.keys(pet.labels)).toEqual(['key']);
    expect(pet.chip_id).toMatch(/^chip-\d{4}$/); // one member of the oneof
    expect(pet.no_chip).toBeFalsy();
    // a message that contains itself ends
    expect(pet.mother.mother.mother.mother.mother).toBeNull();
    const b = await call('PetService/GetPet', { id: '7' });
    expect(b.response).toEqual(a.response);
    // a name asked for is the name answered
    expect(((await call('PetService/GetPet', { id: '8', name: 'Rex' })).response as any).name).toBe('Rex');
  });

  it('streams: a server stream of listLength messages, a client stream answered once, a bidirectional one per message', async () => {
    const seen: string[] = [];
    mock = await startGrpcMockServer(FILES, { listLength: 3, onCall: (e) => seen.push(`${e.method.split('/')[1]} ${e.codeName} ${e.requests.length}>${e.responses}`) });
    const list = await call('PetService/ListPets', { count: 1 });
    expect(list.messages).toHaveLength(3);
    expect(new Set(list.messages!.map((m) => (m.data as any).name)).size).toBeGreaterThan(1);
    const created = await call('PetService/CreatePets', [{ name: 'a' }, { name: 'b' }]);
    expect([created.code, typeof (created.response as any).created]).toEqual([0, 'number']);
    const echo = await call('PetService/Echo', [{ name: 'a' }, { name: 'b' }]);
    expect(echo.messages!.map((m) => (m.data as any).name)).toEqual(['a', 'b']);
    expect(seen).toEqual(['ListPets OK 1>3', 'CreatePets OK 2>1', 'Echo OK 2>2']);
  });
});

describe('a conversation', () => {
  it('a bidirectional stream is answered message by message, before the client ends its stream', async () => {
    const seen: string[] = [];
    mock = await startGrpcMockServer(FILES, { onCall: (e) => seen.push(`${e.codeName} ${e.requests.length}>${e.responses}`) });
    const client = new Client(mock.address, credentials.createInsecure());
    try {
      // (a Pet with only its name, field 2, written by hand: the client waits for each answer before it sends the next)
      const pet = (name: string) => Buffer.concat([Buffer.from([0x12, name.length]), Buffer.from(name)]);
      const stream = client.makeBidiStreamRequest<Buffer, Buffer>('/vet.v1.PetService/Echo', (b) => b, (b) => b);
      const next = () => new Promise<Buffer>((ok, fail) => (stream.once('data', ok), stream.once('error', fail)));
      for (const name of ['first', 'second', 'third']) {
        const answer = next();
        stream.write(pet(name));
        expect((await answer).includes(name)).toBe(true);
      }
      const ended = new Promise<void>((ok) => stream.once('end', () => ok()));
      stream.end();
      await ended;
      for (let i = 0; i < 100 && !seen.length; i++) await new Promise((r) => setTimeout(r, 10));
      expect(seen).toEqual(['OK 3>3']);
      // a call that fails on purpose fails at its first message, not at an end that a waiting client never sends
      const failing = client.makeBidiStreamRequest<Buffer, Buffer>('/vet.v1.PetService/Echo', (b) => b, (b) => b, (() => {
        const md = new Metadata();
        md.set('x-mock-fault', 'error=NOT_FOUND');
        return md;
      })());
      const failed = new Promise<{ code?: number }>((ok) => failing.once('error', ok));
      failing.on('data', () => undefined);
      failing.write(pet('x'));
      expect((await failed).code).toBe(5);
    } finally {
      client.close();
    }
  });
});

describe('what you fix', () => {
  it('fields per message type, and the answer of a method: a message, a list for a stream, an error', async () => {
    mock = await startGrpcMockServer(FILES, {
      overrides: { 'vet.v1.Owner': { email: 'owner@clinic.test' }, Pet: { species: 'DOG' } },
      responses: {
        ListPets: [
          { id: '1', name: 'Rex' },
          { id: '2', name: 'Tom' },
          { id: '3', name: 'Ada' },
        ],
        'vet.v1.PetService/CreatePets': { error: { code: 'PERMISSION_DENIED', message: 'read only' } },
      },
    });
    const pet = (await call('PetService/GetPet', { id: '7' })).response as any;
    expect([pet.species, pet.owner.email, pet.mother.species]).toEqual(['DOG', 'owner@clinic.test', 'DOG']);
    const list = await call('PetService/ListPets', {});
    expect(list.messages!.map((m) => (m.data as any).name)).toEqual(['Rex', 'Tom', 'Ada']);
    const denied = await call('PetService/CreatePets', [{ name: 'a' }]);
    expect([denied.codeName, denied.details]).toEqual(['PERMISSION_DENIED', 'read only']);
  });

  it('refuses a method that is not in the files, a status that is not one, protos without a service, another host', async () => {
    await expect(startGrpcMockServer(FILES, { responses: { GetCat: {} } })).rejects.toThrow(/"GetCat", which is not a method of the proto files/);
    await expect(startGrpcMockServer(FILES, { errorCode: 'BROKEN' })).rejects.toThrow(/"BROKEN" is not a gRPC status/);
    await expect(startGrpcMockServer([COMMON])).rejects.toThrow(/describe no service/);
    await expect(startGrpcMockServer(FILES, { host: '0.0.0.0' })).rejects.toThrow(/only listens on localhost/);
  });

  it('a fixed response that is not a message of the type is an INTERNAL error that says so', async () => {
    mock = await startGrpcMockServer(FILES, { responses: { GetPet: { tags: 'not a list' } } });
    const r = await call('PetService/GetPet', { id: '1' });
    expect(r.codeName).toBe('INTERNAL');
    expect(r.details).toMatch(/The mock's response for vet\.v1\.PetService\/GetPet is not a vet\.v1\.Pet/);
  });
});

describe('faults', () => {
  it('every call fails when the error rate is 100; one call asks for its own with x-mock-fault', async () => {
    const seen: string[] = [];
    mock = await startGrpcMockServer(FILES, { faults: { errorRate: 100 }, errorCode: 'RESOURCE_EXHAUSTED', onCall: (e) => seen.push(`${e.codeName}${e.fault ? ' fault' : ''}`) });
    const bad = await call('PetService/GetPet', { id: '1' });
    expect([bad.codeName, bad.details]).toEqual(['RESOURCE_EXHAUSTED', 'The gRPC mock answered RESOURCE_EXHAUSTED on purpose (a fault)']);
    expect((await call('PetService/ListPets', {})).codeName).toBe('RESOURCE_EXHAUSTED');
    expect((await call('PetService/GetPet', { id: '1' }, [{ key: 'x-mock-fault', value: 'none' }])).code).toBe(0);
    expect(seen).toEqual(['RESOURCE_EXHAUSTED fault', 'RESOURCE_EXHAUSTED fault', 'OK']);
  });

  it('a rate limit: the calls above it end with RESOURCE_EXHAUSTED, one with a fault of its own is not counted', async () => {
    const seen: string[] = [];
    mock = await startGrpcMockServer(FILES, { faults: { rateLimit: { requests: 1, windowSeconds: 60 } }, onCall: (e) => seen.push(`${e.codeName}${e.fault ? ' fault' : ''}`) });
    expect((await call('PetService/GetPet', { id: '1' }, [{ key: 'x-mock-fault', value: 'none' }])).code).toBe(0);
    expect((await call('PetService/GetPet', { id: '1' })).code).toBe(0);
    const over = await call('PetService/GetPet', { id: '1' });
    expect([over.codeName, over.details]).toEqual(['RESOURCE_EXHAUSTED', expect.stringMatching(/^The gRPC mock allows 1 request a minute: try again in \d+ s$/)]);
    expect(seen).toEqual(['OK', 'OK', 'RESOURCE_EXHAUSTED fault']);
  });

  it('without faults: error=NOT_FOUND, error=14, and a late answer', async () => {
    mock = await startGrpcMockServer(FILES);
    expect((await call('PetService/GetPet', { id: '1' }, [{ key: 'x-mock-fault', value: 'error=NOT_FOUND' }])).codeName).toBe('NOT_FOUND');
    // (the client reports UNAVAILABLE as a network error: the server could not be reached, as far as it can tell)
    await expect(call('PetService/GetPet', { id: '1' }, [{ key: 'x-mock-fault', value: 'error=14' }])).rejects.toThrow(/UNAVAILABLE: The gRPC mock answered UNAVAILABLE on purpose/);
    await expect(call('PetService/GetPet', { id: '1' }, [{ key: 'x-mock-fault', value: 'error' }])).rejects.toThrow(/UNAVAILABLE/);
    const t0 = Date.now();
    expect((await call('PetService/GetPet', { id: '1' }, [{ key: 'x-mock-fault', value: 'delay=150' }])).code).toBe(0);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(140);
  });
});
