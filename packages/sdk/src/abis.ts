export const IDENTITY_ABI = [
  'function registerAgent(address agentAddress, bytes32 ed25519PubKey, bytes signature) returns (bytes32 didHash)',
  'function registrationDigest(address agentAddress, address operator, bytes32 ed25519PubKey) view returns (bytes32)',
  'function getIdentity(bytes32 didHash) view returns (tuple(address operator, address agentAddress, bytes32 ed25519PubKey, uint8 status, uint256 registeredAt))',
  'function computeDidHash(address agentAddress) view returns (bytes32)',
  'function isActive(bytes32 didHash) view returns (bool)',
  'function rotatePublicKey(bytes32 didHash, bytes32 newEd25519PubKey)',
  'function updateStatus(bytes32 didHash, uint8 newStatus)',
  'function getOperatorAgents(address operator) view returns (bytes32[])',
  'event AgentRegistered(bytes32 indexed didHash, address indexed operator, address indexed agentAddress, bytes32 ed25519PubKey)',
] as const;

export const REPUTATION_ABI = [
  'function getReputation(bytes32 didHash) view returns (tuple(uint8 feeScore, uint8 successScore, uint8 ageScore, uint8 externalScore, uint8 communityScore, uint8 propagationScore, uint256 lastUpdated))',
  'function getTotalScore(bytes32 didHash) view returns (uint8)',
  'function getEarnedScore(bytes32 didHash) view returns (uint8)',
  'function meetsThreshold(bytes32 didHash, uint8 threshold) view returns (bool)',
  'function evidenceRoots(bytes32 didHash) view returns (bytes32)',
  'function verifyEvidence(bytes32 didHash, bytes32 leaf, bytes32[] proof) view returns (bool)',
  'function getPendingScore(bytes32 didHash) view returns (tuple(tuple(uint8 feeScore, uint8 successScore, uint8 ageScore, uint8 externalScore, uint8 communityScore, uint8 propagationScore, uint256 lastUpdated) data, uint256 proposedAt, bool exists, bytes32 evidenceRoot, address proposer, uint256 finalizableAt))',
] as const;

export const STAKING_ABI = [
  'function depositStake(bytes32 didHash, uint256 amount)',
  'function initiateWithdrawal(bytes32 didHash, uint256 amount)',
  'function claimWithdrawal(bytes32 didHash)',
  'function getStake(bytes32 didHash) view returns (uint256)',
  'function hasMinimumStake(bytes32 didHash) view returns (bool)',
  'function minimumStake() view returns (uint256)',
  'function unbondingPeriod() view returns (uint256)',
  'function getPendingWithdrawal(bytes32 didHash) view returns (uint256 amount, uint256 claimableAt)',
  'function getSlashProposal(bytes32 didHash) view returns (tuple(bytes32 didHash, address reporter, address victim, uint256 initiatedAt, uint8 state, bytes evidenceHash, uint256 challengeDeadline, uint256 disputedAt))',
  'function svrToken() view returns (address)',
] as const;

// Minimal ERC-20 surface needed to fund a stake deposit.
export const ERC20_ABI = [
  'function allowance(address owner, address spender) view returns (uint256)',
  'function approve(address spender, uint256 amount) returns (bool)',
  'function balanceOf(address owner) view returns (uint256)',
  'function decimals() view returns (uint8)',
] as const;

// The ERC-8004 Validation Registry (v2.0.0), as far as asking for and reading Sigvara's answer goes.
export const VALIDATION_REGISTRY_ABI = [
  'function validationRequest(address validatorAddress, uint256 agentId, string requestURI, bytes32 requestHash)',
  'function getValidationStatus(bytes32 requestHash) view returns (address validatorAddress, uint256 agentId, uint8 response, bytes32 responseHash, string tag, uint256 lastUpdate)',
  'function getAgentValidations(uint256 agentId) view returns (bytes32[])',
] as const;

// SigvaraValidator (docs/adr/0014-answer-erc8004-validation-requests.md).
export const SIGVARA_VALIDATOR_ABI = [
  'function keptRequest(uint256 agentId) view returns (bytes32)',
] as const;
