import { describe, it, expect, vi, beforeEach } from 'vitest';

// A fake chain behind ethers.Contract: the Validation Registry's requests and SigvaraValidator's kept requests.
// The rest of ethers is real, so the file, its encoding and its hash are what a consumer gets.
const world = {
  chainId: 5042002n,
  requests: new Map<string, [string, bigint, number, string, string, bigint]>(),
  byAgent: new Map<bigint, string[]>(),
  kept: new Map<bigint, string>(),
  sent: [] as Array<{ validator: string; id: bigint; uri: string; hash: string }>,
  reads: 0,
};

vi.mock('ethers', async (importOriginal) => {
  const mod = await importOriginal<typeof import('ethers')>();
  class FakeContract {
    constructor(public target: string, _abi: unknown, _runner: unknown) {}
    async getAgentValidations(id: bigint) { world.reads++; return world.byAgent.get(id) ?? []; }
    async getValidationStatus(hash: string) {
      world.reads++;
      const r = world.requests.get(hash);
      if (!r) throw new Error('unknown');
      return r;
    }
    async validationRequest(validator: string, id: bigint, uri: string, hash: string) {
      world.sent.push({ validator, id, uri, hash });
      return { wait: async () => ({ hash: '0xsent' }) };
    }
    async keptRequest(id: bigint) { world.reads++; return world.kept.get(id) ?? mod.ethers.ZeroHash; }
  }
  return { ...mod, ethers: { ...mod.ethers, Contract: FakeContract } };
});

import { ethers } from 'ethers';
import { requestValidation, readValidation, validationRequestFile, ARC_TESTNET_VALIDATION } from '../src/validation';

const D = ARC_TESTNET_VALIDATION;
const OTHER = '0x00000000000000000000000000000000000000b0';
const provider = { getNetwork: async () => ({ chainId: world.chainId }) } as unknown as ethers.Provider;
const signer = { provider, getAddress: async () => '0x00000000000000000000000000000000000000a0' } as unknown as ethers.Signer;
const hashOf = (n: number) => `0x${n.toString(16).padStart(64, '0')}`;
const AT = new Date('2026-11-29T02:57:47.123Z');

beforeEach(() => {
  world.chainId = 5042002n;
  world.requests.clear();
  world.byAgent.clear();
  world.kept.clear();
  world.sent.length = 0;
  world.reads = 0;
});

describe('validationRequestFile', () => {
  it('names the agent, the validator and the time, and commits to them', () => {
    const r = validationRequestFile(897766, D, AT);
    expect(r.file).toBe(
      '{"kind":"sigvara-score","agentRegistry":"eip155:5042002:0x8004A818BFB912233c491871b3d84c89A494BD9e",' +
        '"agentId":"897766","validator":"0x66A2F051C32CD897082840fe3bae59Df3833c263","createdAt":"2026-11-29T02:57:47.123Z"}'
    );
    expect(r.uri.startsWith('data:application/json;base64,')).toBe(true);
    expect(ethers.toUtf8String(ethers.decodeBase64(r.uri.slice('data:application/json;base64,'.length)))).toBe(r.file);
    expect(r.hash).toBe(ethers.keccak256(ethers.toUtf8Bytes(r.file)));
  });

  it('gives another hash a millisecond later, so no two requests share one', () => {
    expect(validationRequestFile(897766, D, AT).hash).not.toBe(validationRequestFile(897766, D, new Date(AT.getTime() + 1)).hash);
  });

  it('refuses an agent id that is not a whole number of zero or more', () => {
    expect(() => validationRequestFile(-1, D, AT)).toThrow('negative');
    expect(() => validationRequestFile('1.5', D, AT)).toThrow();
  });
});

describe('requestValidation', () => {
  it('opens one request naming SigvaraValidator, with the file as its URI and hash', async () => {
    const r = await requestValidation(signer, 897766n, D, { createdAt: AT });
    const file = validationRequestFile(897766n, D, AT);
    expect(world.sent).toEqual([{ validator: D.validator, id: 897766n, uri: file.uri, hash: file.hash }]);
    expect(r).toEqual({ txHash: '0xsent', requestHash: file.hash, requestURI: file.uri });
  });

  it('goes ahead when the agent asked other validators only', async () => {
    world.byAgent.set(897766n, [hashOf(1)]);
    world.requests.set(hashOf(1), [OTHER, 897766n, 0, ethers.ZeroHash, '', 0n]);
    await requestValidation(signer, 897766n, D, { createdAt: AT });
    expect(world.sent).toHaveLength(1);
  });

  it('refuses when the agent has asked SigvaraValidator already, answered or not, and sends nothing', async () => {
    world.byAgent.set(897766n, [hashOf(1), hashOf(2)]);
    world.requests.set(hashOf(1), [OTHER, 897766n, 0, ethers.ZeroHash, '', 0n]);
    world.requests.set(hashOf(2), [D.validator.toLowerCase(), 897766n, 0, ethers.ZeroHash, '', 0n]);
    await expect(requestValidation(signer, 897766n, D)).rejects.toThrow(`in request ${hashOf(2)}`);
    expect(world.sent).toEqual([]);
  });

  it('refuses a provider on another chain before reading or sending anything', async () => {
    world.chainId = 5042n;
    await expect(requestValidation(signer, 897766n, D)).rejects.toThrow('chain 5042');
    expect(world.reads).toBe(0);
    expect(world.sent).toEqual([]);
  });

  it('refuses a signer without a provider', async () => {
    const bare = { provider: null } as unknown as ethers.Signer;
    await expect(requestValidation(bare, 897766n, D)).rejects.toThrow('provider');
  });
});

describe('readValidation', () => {
  const answered = (tag: string, response: number, validator = D.validator, agent = 897766n) => {
    world.kept.set(897766n, hashOf(9));
    world.requests.set(hashOf(9), [validator, agent, response, hashOf(7), tag, 1795921961n]);
  };

  it('says none while no request of the agent has been answered', async () => {
    expect(await readValidation(provider, 897766n, D)).toEqual({ status: 'none' });
  });

  it('reads the score, the time and the hashes of a live answer', async () => {
    answered('sigvara', 51);
    expect(await readValidation(provider, '897766', D)).toEqual({
      status: 'answered', score: 51, lastUpdate: 1795921961, requestHash: hashOf(9), responseHash: hashOf(7),
    });
  });

  it('reads a slashed agent as answered with 0', async () => {
    answered('sigvara', 0);
    expect(await readValidation(provider, 897766n, D)).toMatchObject({ status: 'answered', score: 0 });
  });

  it('reads a retired answer as having no score', async () => {
    answered('sigvara-unlinked', 0);
    expect(await readValidation(provider, 897766n, D)).toEqual({
      status: 'retired', lastUpdate: 1795921961, requestHash: hashOf(9), responseHash: hashOf(7),
    });
  });

  it('refuses an answer that names another validator or agent', async () => {
    answered('sigvara', 51, OTHER);
    await expect(readValidation(provider, 897766n, D)).rejects.toThrow('does not name');
    answered('sigvara', 51, D.validator, 897767n);
    await expect(readValidation(provider, 897766n, D)).rejects.toThrow('does not name');
  });

  it('refuses a tag SigvaraValidator does not write', async () => {
    answered('starred', 51);
    await expect(readValidation(provider, 897766n, D)).rejects.toThrow('"starred"');
  });

  it('refuses a provider on another chain before reading anything', async () => {
    world.chainId = 1n;
    await expect(readValidation(provider, 897766n, D)).rejects.toThrow('chain 1,');
    expect(world.reads).toBe(0);
  });
});
