import { ethers } from 'ethers';
import { SIGVARA_VALIDATOR_ABI, VALIDATION_REGISTRY_ABI } from './abis';

// Sigvara's answers in the ERC-8004 Validation Registry
// (https://github.com/RunTimeAdmin/sigvara/blob/main/docs/adr/0014-answer-erc8004-validation-requests.md).
// An ERC-8004 agent linked to a Sigvara agent opens one request naming SigvaraValidator, and Sigvara answers it
// with that agent's spendable score and keeps the answer current.

/** Where Sigvara answers validation requests on one chain. */
export interface ValidationDeployment {
  /** The chain the registries are on. */
  chainId: number;
  /** The ERC-8004 Identity Registry, whose agents ask. */
  identityRegistry: string;
  /** The ERC-8004 Validation Registry, which holds the requests and the answers. */
  validationRegistry: string;
  /** SigvaraValidator, the validator a request names. */
  validator: string;
}

/**
 * Arc testnet. The same addresses are in deployments/5042002.json, and the validator's is also the metadata key
 * `sigvaraValidator` on Sigvara's own ERC-8004 registration, agent 897764.
 */
export const ARC_TESTNET_VALIDATION: Readonly<ValidationDeployment> = Object.freeze({
  chainId: 5042002,
  identityRegistry: '0x8004A818BFB912233c491871b3d84c89A494BD9e',
  validationRegistry: '0x8004Cb1BF31DAf7788923b405b754f57acEB4272',
  validator: '0x66A2F051C32CD897082840fe3bae59Df3833c263',
});

// The tags SigvaraValidator writes: a live answer, and one retired because its link ended.
const TAG = 'sigvara';
const RETIRED_TAG = 'sigvara-unlinked';

export interface ValidationRequestFile {
  /** The JSON the request commits to. */
  file: string;
  /** The request's `requestURI`: a `data:application/json;base64,` URI holding the file. */
  uri: string;
  /** The request's `requestHash`: keccak256 of the file. */
  hash: string;
}

export interface RequestValidationResult {
  txHash: string;
  requestHash: string;
  requestURI: string;
}

/**
 * Sigvara's answer for one ERC-8004 agent.
 * - `none`: no request of the agent's has been answered yet. It may not have asked, or not be linked.
 * - `answered`: `score` is the linked Sigvara agent's spendable score, 0 to 100, and 0 after a slash.
 * - `retired`: the link ended, or the score moved to a newer ERC-8004 agent of the same operator. No score.
 *
 * `lastUpdate` is the answer's block time in seconds. An unchanged answer is sent again every 7 days, so one much
 * older than that is no longer being kept current.
 */
export type SigvaraValidation =
  | { status: 'none' }
  | { status: 'answered'; score: number; lastUpdate: number; requestHash: string; responseHash: string }
  | { status: 'retired'; lastUpdate: number; requestHash: string; responseHash: string };

function agentIdOf(agentId: bigint | number | string): bigint {
  const id = BigInt(agentId);
  if (id < 0n) throw new Error(`ERC-8004 agent id ${agentId} is negative`);
  return id;
}

async function onChain(provider: ethers.Provider | null, deployment: ValidationDeployment): Promise<void> {
  if (!provider) throw new Error('A provider is needed to read the chain');
  const chainId = Number((await provider.getNetwork()).chainId);
  if (chainId !== deployment.chainId) {
    throw new Error(`The provider is on chain ${chainId}, and the deployment is on chain ${deployment.chainId}`);
  }
}

/**
 * The file an ERC-8004 agent opens its request with. It names the agent, the validator and the time, so no two
 * requests share a hash. Sigvara does not read it: the answer needs nothing from it.
 */
export function validationRequestFile(
  agentId: bigint | number | string,
  deployment: ValidationDeployment,
  createdAt: Date = new Date()
): ValidationRequestFile {
  const file = JSON.stringify({
    kind: 'sigvara-score',
    agentRegistry: `eip155:${deployment.chainId}:${ethers.getAddress(deployment.identityRegistry)}`,
    agentId: agentIdOf(agentId).toString(),
    validator: ethers.getAddress(deployment.validator),
    createdAt: createdAt.toISOString(),
  });
  const bytes = ethers.toUtf8Bytes(file);
  return { file, uri: `data:application/json;base64,${ethers.encodeBase64(bytes)}`, hash: ethers.keccak256(bytes) };
}

/**
 * Asks Sigvara to answer for an ERC-8004 agent, from the agent's owner or an operator it approved: opens a request
 * naming SigvaraValidator in the Validation Registry. Sigvara answers the first request an agent opens naming it,
 * with the spendable score of the Sigvara agent it is linked to (an agent that is not linked yet is answered once it
 * links), and keeps that answer current. A second request would never be answered, so this refuses when the agent
 * has already opened one, which costs one read per request the agent has opened.
 */
export async function requestValidation(
  signer: ethers.Signer,
  agentId: bigint | number | string,
  deployment: ValidationDeployment,
  options: { createdAt?: Date } = {}
): Promise<RequestValidationResult> {
  const id = agentIdOf(agentId);
  await onChain(signer.provider, deployment);
  const registry = new ethers.Contract(deployment.validationRegistry, VALIDATION_REGISTRY_ABI, signer);
  const validator = ethers.getAddress(deployment.validator);
  for (const hash of (await registry.getAgentValidations(id)) as string[]) {
    const [named] = await registry.getValidationStatus(hash);
    if (ethers.getAddress(named) === validator) {
      throw new Error(`ERC-8004 agent ${id} has already asked SigvaraValidator, in request ${hash}. It answers an agent's first request only, so another would never be answered`);
    }
  }
  const request = validationRequestFile(id, deployment, options.createdAt);
  const tx = await registry.validationRequest(validator, id, request.uri, request.hash);
  const receipt = await tx.wait();
  return { txHash: receipt.hash, requestHash: request.hash, requestURI: request.uri };
}

/**
 * Reads Sigvara's answer for an ERC-8004 agent: the request SigvaraValidator keeps for the agent, then that request's
 * status in the Validation Registry. This costs the same however many requests the agent has opened, which
 * `getSummary` does not, since it reads every one. It refuses an answer that does not name this agent and validator.
 */
export async function readValidation(
  provider: ethers.Provider,
  agentId: bigint | number | string,
  deployment: ValidationDeployment
): Promise<SigvaraValidation> {
  const id = agentIdOf(agentId);
  await onChain(provider, deployment);
  const validator = new ethers.Contract(deployment.validator, SIGVARA_VALIDATOR_ABI, provider);
  const kept: string = await validator.keptRequest(id);
  if (kept === ethers.ZeroHash) return { status: 'none' };
  const registry = new ethers.Contract(deployment.validationRegistry, VALIDATION_REGISTRY_ABI, provider);
  const [named, agent, response, responseHash, tag, lastUpdate] = await registry.getValidationStatus(kept);
  if (ethers.getAddress(named) !== ethers.getAddress(deployment.validator) || BigInt(agent) !== id) {
    throw new Error(`Request ${kept} does not name ERC-8004 agent ${id} and SigvaraValidator. Check the deployment's addresses`);
  }
  const answer = { lastUpdate: Number(lastUpdate), requestHash: kept, responseHash: String(responseHash) };
  if (tag === TAG) return { status: 'answered', score: Number(response), ...answer };
  if (tag === RETIRED_TAG) return { status: 'retired', ...answer };
  throw new Error(`Request ${kept} carries the tag "${tag}", which SigvaraValidator does not write`);
}
