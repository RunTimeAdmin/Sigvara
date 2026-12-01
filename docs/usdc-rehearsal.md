# USDC stake and bond rehearsal on Arc testnet

On Arc mainnet the agent stake and the oracle operator bond are held in USDC ([ADR 0015](adr/0015-agent-stake-in-usdc.md),
[ADR 0016](adr/0016-operator-bond-in-usdc.md)), and every figure for them is written in USDC's 6 decimals. Before the mainnet
deploy, step 2 of ADR 0015's rollout and step 3 of ADR 0016's run the deployment once on Arc testnet (chain 5042002) with
testnet USDC, from a separate checkout so that the live testnet artifact is not replaced, to check those amounts end to end.
This is the record of that run, on 1 December 2026, from main at
[`839a209`](https://github.com/RunTimeAdmin/Sigvara/commit/839a209).

It is a rehearsal, not the deployment. Every key is a throwaway testnet key, the deployer holds every admin role, and
testnet USDC has no value. The live testnet deployment and its artifact were not touched.

## What was deployed

The three deploy scripts ran from the separate checkout, each simulated first and then broadcast with `--slow`, with
`DEPLOYER_PRIVATE_KEY` set to the throwaway deployer's key:

```sh
STAKE_TOKEN_ADDRESS=0x3600000000000000000000000000000000000000 MINIMUM_STAKE=5000000 ORACLE_ADDRESS=<operator> \
  forge script script/Deploy.s.sol --rpc-url arc_testnet --broadcast --slow
BOND_TOKEN_ADDRESS=0x3600000000000000000000000000000000000000 ORACLE_BOND_AMOUNT=1000000000 SLASHER_ADDRESS=<slasher> \
  forge script script/DeployOracleBond.s.sol --rpc-url arc_testnet --broadcast --slow
IDENTITY_ADDRESS=<identity> REPUTATION_ADDRESS=<reputation> STAKING_ADDRESS=<staking> SMOKE_AGENT=<agent> \
  forge script script/DeployReader.s.sol --rpc-url arc_testnet --broadcast --slow
```

Both registries were deployed at the mainnet figures: a minimum stake of 5,000,000 units (5 USDC) and a bond of
1,000,000,000 units (1,000 USDC). The 18 transactions, in blocks 75,111,740 to 75,112,285, all succeeded,
and the Reader's deploy script read the agent's standing through the new Reader as its smoke test.

| Contract | Address |
|---|---|
| Stake and bond token | Arc testnet USDC, [`0x3600…0000`](https://explorer.testnet.arc.io/address/0x3600000000000000000000000000000000000000), 6 decimals |
| `SigvaraIdentity` | [`0x454d…a0dB`](https://explorer.testnet.arc.io/address/0x454db8EDF6059DaDcb1978157Fe9a6E2ec2da0dB) |
| `SigvaraReputation` | [`0xb315…688a`](https://explorer.testnet.arc.io/address/0xb315E929041cCfd0f58E49e2e96b7e089F54688a) |
| `SigvaraStaking` | [`0xDEf0…f155`](https://explorer.testnet.arc.io/address/0xDEf0A3Bc7C6Cc1eAeF34b787f93Ab8b8653af155) |
| `SigvaraOracleBond` | [`0x1066…6107`](https://explorer.testnet.arc.io/address/0x106649c3F082fcD3BA0F59C070814ad6592d6107) |
| `SigvaraReader` | [`0xDD80…2B11`](https://explorer.testnet.arc.io/address/0xDD809AAe548d4d4D7B5BdDb0Bfafc9CE0D592B11) |

| Key | Address |
|---|---|
| Deployer, holding every admin role | [`0x40E1…789f`](https://explorer.testnet.arc.io/address/0x40E1d059E36a9BFca4Dee0Ff9e8846AD4B75789f) |
| Oracle operator (`ORACLE_ADDRESS`), bonded | [`0xB1c9…22f2`](https://explorer.testnet.arc.io/address/0xB1c9736C74D0eF692049a9a0cd5E50004C1222f2) |
| Agent operator | [`0x5A20…6810`](https://explorer.testnet.arc.io/address/0x5A201B0B0c68E950ea544a3293D0332f9e3b6810) |
| Agent | [`0xaEA5…3842`](https://explorer.testnet.arc.io/address/0xaEA5c6235C69B09214E433631E10a72b82D13842) |
| Slasher | [`0xDf45…8Dd1`](https://explorer.testnet.arc.io/address/0xDf45709241D81B6e690fAD20b8eBd768f27A8Dd1) |

The three keys that send transactions were funded with 11.8 testnet USDC from a test wallet.

## What was checked

30 checks, all passed. Each transaction below succeeded; the refusals are `eth_call`s, so they cost nothing and
changed nothing.

### Agent stake

| Check | Result |
|---|---|
| staking holds USDC (svrToken) | `0x3600000000000000000000000000000000000000` |
| staking minimumStake | `5000000` |
| registration signature verifies | true |
| agent active before any stake | false |
| stake after 4.999999 | `4999999` |
| hasMinimumStake at 4.999999 | false |
| agent active at 4.999999 | false |
| stake after 5 | `5000000` |
| hasMinimumStake at 5 | true |
| agent active at 5 | true |
| staking USDC balance | `5000000` |

| Transaction | Hash | Block |
|---|---|---|
| registerAgent | [`0xfc5a7541…d249`](https://explorer.testnet.arc.io/tx/0xfc5a7541314cb8d4fe3af1fdd61d564e71d606124086250b927377ace7c9d249) | 75,112,060 |
| approve staking 5 USDC | [`0x7b8987da…635f`](https://explorer.testnet.arc.io/tx/0x7b8987da41bf19e1ecf92d22638d3c323ea4a4caad5182d538809a25d62a635f) | 75,112,070 |
| depositStake 4.999999 USDC | [`0x39e3d7d0…a9e1`](https://explorer.testnet.arc.io/tx/0x39e3d7d0a48bf68a81bcb5291e40ba4a9166367279f8c8ba1e646015b313a9e1) | 75,112,080 |
| depositStake 0.000001 USDC | [`0x64b4ddda…c015`](https://explorer.testnet.arc.io/tx/0x64b4ddda0649c94ab08e44c266d2752a120dd9437e5390f2481069d3af97c015) | 75,112,090 |

### Operator bond

| Check | Result |
|---|---|
| bond registry holds USDC (svr) | `0x3600000000000000000000000000000000000000` |
| bondAmount as deployed (1,000 USDC) | `1000000000` |
| bondAmount after setter | `3000000` |
| bondOf after 2.999999 | `2999999` |
| admit at 2.999999 reverts | reverts, `InsufficientBond` |
| bondOf after 3 | `3000000` |
| isActiveOperator after admit | true |
| bond registry USDC balance | `3000000` |
| operator keeps a gas balance after bonding | true |

| Transaction | Hash | Block |
|---|---|---|
| setBondAmount 3 USDC (testnet figure) | [`0x10de14bc…a261`](https://explorer.testnet.arc.io/tx/0x10de14bc3d1d02f5722c02901e30a2ca7ac9617430155c71807271fed699a261) | 75,112,122 |
| approve bond 3 USDC | [`0x619f5406…6273`](https://explorer.testnet.arc.io/tx/0x619f5406a8a77715ae21bc87996fe5535cb771b93c359b9dd8d7ac228a926273) | 75,112,132 |
| depositBond 2.999999 USDC | [`0x0043bfab…cd1a`](https://explorer.testnet.arc.io/tx/0x0043bfab29b0a6395bc2789cd1faa3a8d5e984cec764203e216862621a92cd1a) | 75,112,142 |
| depositBond 0.000001 USDC | [`0x4288e8c3…8f05`](https://explorer.testnet.arc.io/tx/0x4288e8c336b63760c0a3ad3a8f6695094ec6ec8c7f49beed7d82c1a32d7d8f05) | 75,112,152 |
| admit | [`0xc9ab7122…8558`](https://explorer.testnet.arc.io/tx/0xc9ab71220eeda248541accc3df7d4328a1d97960428049afbbfa31a6c4978558) | 75,112,162 |

### Proposal gate

| Check | Result |
|---|---|
| reputation reads the bond registry | `0x106649c3F082fcD3BA0F59C070814ad6592d6107` |
| bonded operator may propose (3 USDC bond, 3 USDC figure) | allowed (eth_call) |
| isActiveOperator at the 1,000 USDC figure | false |
| proposal at the 1,000 USDC figure reverts | reverts, `OracleNotBonded` |
| isActiveOperator back at 3 USDC | true |
| bonded operator may propose again | allowed (eth_call) |
| proposal from a key without ORACLE_ROLE reverts | reverts, `AccessControlUnauthorizedAccount` |

| Transaction | Hash | Block |
|---|---|---|
| setOperatorBond | [`0x222ac670…5756`](https://explorer.testnet.arc.io/tx/0x222ac67042633034591e2f861cfe4a14ea407720d98408564b2ba0974f7b5756) | 75,112,186 |
| setBondAmount 1,000 USDC | [`0x6b3a5d87…4d0b`](https://explorer.testnet.arc.io/tx/0x6b3a5d877ba1e59a1ecb35a4bb7087b2fc808092b594e250db292da06c984d0b) | 75,112,196 |
| setBondAmount 3 USDC | [`0x0d0b29e7…74b3`](https://explorer.testnet.arc.io/tx/0x0d0b29e7277eb8dcffbd0c6331a61efbac6daa82333359fd4914a5ae932f74b3) | 75,112,206 |

### Reader

| Check | Result |
|---|---|
| reader isTrusted(agent, 0, 5 USDC) | true |
| reader isTrusted(agent, 0, 5.000001 USDC) | false |
| reader isTrusted(agent, 0, 5 USDC written in 18 decimals) | false |

## What it shows

- Both deploy scripts take USDC and figures in 6 decimals off mainnet, and `Deploy.s.sol` records the stake token in the
  artifact as `stakeToken`.
- The minimum and the bond hold to the unit. 4.999999 USDC leaves an agent inactive and 0.000001 more activates it.
  2.999999 USDC leaves an operator unadmittable (`InsufficientBond`) and 0.000001 more lets it in.
- `setBondAmount` takes a figure in 6 decimals, and `isActiveOperator` follows it at once. At 1,000 USDC the operator holding
  3 USDC stops being active and the reputation registry refuses its proposal (`OracleNotBonded`); back at 3 USDC it may
  propose again.
- The Reader compares `minBond` in the stake token's decimals. The agent holding 5 USDC passes at `5000000` and fails at
  `5000001`, and 5 USDC written in 18 decimals (`5000000000000000000`) asks for more than any agent holds.

## What it does not cover

- The refusals that run only on chain 5042: the USDC token checks, the floors and the ceilings. The deploy script tests and
  the mutation campaign (`scripts/mutation/mutate-p4-floors.sh`, 20 of 20 caught) cover them.
- A slash, a dispute or a withdrawal. Their periods are days long, and the stake and the bond stay deposited.
- The figures at full size. The bond was lowered to 3 USDC for the operator flow because the throwaway operator held 3.5
  testnet USDC. The arithmetic is the same at any figure.
- The move of the live testnet deployment to USDC: step 4 of ADR 0015's rollout and step 5 of ADR 0016's, after the
  simulation that ends on 9 December 2026.

## Notes for the mainnet deploy

- The artifact records the stake token but not the bond registry's token, and `DeployReader.s.sol` does not write the
  artifact at all. `scripts/check-mainnet.sh` reads the bond token from the contract, and the Reader's address has to be
  added to the artifact by hand.
- `Deploy.s.sol` logged `Stake token supply: (unreadable)`. Inside forge's simulation the call to Arc USDC's `totalSupply`
  does not succeed, although the same call answers over RPC; `decimals` reads 6 in both. Nothing depends on the log line.
- Forge estimated gas on Arc testnet at 51 to 66 gwei during the run. The deployer spent 0.58 USDC in all, its five later calls
  included.
