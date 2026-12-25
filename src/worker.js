const { TornadoFeeOracleV4 } = require('@tornado/tornado-oracles')

const tornadoABI = require('../abis/tornadoABI.json')
const tornadoProxyABI = require('../abis/tornadoProxyABI.json')
const { queue } = require('./queue')
const {
  getInstance,
  isAddress,
  toBN,
  toWei,
  fromWei,
  toChecksumAddress,
  RelayerError,
  logRelayerError,
} = require('./utils')
const { jobType, status } = require('./constants')
const {
  torn,
  netId,
  privateKey,
  httpRpcUrl,
  oracleRpcUrl,
  tornadoServiceFee,
  tornadoGoerliProxy,
  tornadoRouter,
  rewardAccount,
} = require('./config')
const resolver = require('./modules/resolver')
const { TxManager } = require('@tornado/tx-manager')
const { redis } = require('./modules/redis')
const getWeb3 = require('./modules/web3')

let web3
let currentTx
let currentJob
let txManager
let lastWithdrawalQuoteGasPrice
const MAINNET_GLAMSTERDAM_GAS_LIMIT = 800000
const MAINNET_MIN_PRIORITY_GWEI = 0.05
const MAX_WITHDRAWAL_GAS_LIMIT = 2000000
const MAX_REFUND = toBN(toWei('0.1')) // relayer pays the refund in ETH from its own balance

function parseMaxGasPriceConfig() {
  const raw = process.env.MAX_GAS_PRICE
  if (raw === undefined || String(raw).trim() === '') {
    return { gwei: '1000', wei: toBN(toWei('1000', 'gwei')), isExplicit: false }
  }
  const trimmed = String(raw).trim()
  if (!/^\d+(?:\.\d{1,9})?$/.test(trimmed)) {
    throw new RelayerError(`Invalid MAX_GAS_PRICE: ${raw}`, 1)
  }
  const wei = toBN(toWei(trimmed, 'gwei'))
  if (wei.isZero()) {
    throw new RelayerError(`Invalid MAX_GAS_PRICE: ${raw}`, 1)
  }
  return { gwei: trimmed, wei, isExplicit: true }
}

function getBaseFeeReserveBps() {
  const raw = process.env.BASE_FEE_RESERVE_PERCENTAGE
  if (raw === undefined || String(raw).trim() === '') {
    return 2500
  }
  const trimmed = String(raw).trim()
  if (!/^\d+(?:\.\d{1,2})?$/.test(trimmed)) {
    throw new RelayerError(`Invalid BASE_FEE_RESERVE_PERCENTAGE: ${raw}`, 1)
  }
  const [whole, frac = ''] = trimmed.split('.')
  const bps = Number(whole) * 100 + Number(frac.padEnd(2, '0'))
  if (!Number.isSafeInteger(bps) || bps > 1000000) {
    throw new RelayerError(`Invalid BASE_FEE_RESERVE_PERCENTAGE: ${raw}`, 1)
  }
  return bps
}

function parseConfirmationsConfig() {
  const raw = process.env.CONFIRMATIONS
  if (raw === undefined || String(raw).trim() === '') {
    return undefined
  }
  const trimmed = String(raw).trim()
  if (!/^\d+$/.test(trimmed)) {
    throw new RelayerError(`Invalid CONFIRMATIONS: ${raw}`, 1)
  }
  const parsed = Number(trimmed)
  if (!Number.isSafeInteger(parsed)) {
    throw new RelayerError(`Invalid CONFIRMATIONS: ${raw}`, 1)
  }
  return parsed
}

class MainnetGlamsterdamFeeOracleV4 extends TornadoFeeOracleV4 {
  constructor(chainId, rpcUrl, defaultGasPrices) {
    super(chainId, rpcUrl, defaultGasPrices)
    if (chainId === 1 && this.oracle && this.oracle.eip1559 && this.oracle.eip1559.configuration) {
      this.oracle.eip1559.configuration.minPriority = MAINNET_MIN_PRIORITY_GWEI
    }
  }

  getGasLimit(tx, type = 'other', bumpPercent = 0) {
    if (this.chainId === 1) {
      if (type === 'user_withdrawal') {
        return Promise.resolve(Math.floor((MAINNET_GLAMSTERDAM_GAS_LIMIT * (100 + bumpPercent)) / 100))
      }
      if (type === 'relayer_withdrawal') {
        return Promise.resolve(
          Math.floor((MAINNET_GLAMSTERDAM_GAS_LIMIT * (100 + (bumpPercent || 25))) / 100),
        )
      }
      if (type === 'relayer_withdrawal_check_v4') {
        const baseLimit =
          tx && Number.isFinite(tx.estimatedGasLimit) && tx.estimatedGasLimit > MAINNET_GLAMSTERDAM_GAS_LIMIT
            ? tx.estimatedGasLimit
            : MAINNET_GLAMSTERDAM_GAS_LIMIT
        return Promise.resolve(Math.floor((baseLimit * 75) / 100))
      }
    }
    return super.getGasLimit(tx, type, bumpPercent)
  }

  async getGasParams(tx, txType = 'other', bumpGasLimitPercent, bumpGasPricePercent, speed) {
    if (this.chainId === 1 && txType === 'relayer_withdrawal_check_v4' && tx && tx.gasPriceOverride) {
      const gasLimit = await this.getGasLimit(tx, txType, bumpGasLimitPercent)
      return { gasPrice: tx.gasPriceOverride, gasLimit, l1Fee: '0x00' }
    }
    return super.getGasParams(tx, txType, bumpGasLimitPercent, bumpGasPricePercent, speed)
  }
}

const feeOracle = new MainnetGlamsterdamFeeOracleV4(netId, oracleRpcUrl)

async function start() {
  try {
    await clearErrors()
    web3 = getWeb3()
    const maxGasPriceConfig = parseMaxGasPriceConfig()
    const confirmations = parseConfirmationsConfig()
    getBaseFeeReserveBps()
    const txManagerConfig = {
      THROW_ON_REVERT: false,
      ...(confirmations !== undefined ? { CONFIRMATIONS: confirmations } : {}),
      ...(maxGasPriceConfig.isExplicit ? { MAX_GAS_PRICE: maxGasPriceConfig.gwei } : {}),
    }
    txManager = new TxManager({
      privateKey,
      rpcUrl: httpRpcUrl,
      config: txManagerConfig,
      gasPriceOracleConfig:
        netId === 1 ? { chainId: netId, minPriority: MAINNET_MIN_PRIORITY_GWEI } : { chainId: netId },
    })
    queue.process(processJob)
    console.log('Worker started')
  } catch (e) {
    await logRelayerError(redis, e)
    console.error('error on start worker', e.message)
  }
}

function checkFee({ data }) {
  return checkTornadoFee(data, { gasPriceOverride: lastWithdrawalQuoteGasPrice })
}

async function checkTornadoFee({ args, contract }, feeCheckOptions = {}) {
  const { currency, amount, decimals } = getInstance(contract)
  const [userProvidedFee, refund] = [args[4], args[5]]
  if (toBN(refund).gt(MAX_REFUND)) {
    throw new RelayerError('Refund is too high', 0)
  }

  const ethPrice = await redis.hget('prices', currency)
  if (
    (netId === 1 || netId === 5) &&
    currency.toLowerCase() !== 'eth' &&
    (!ethPrice || toBN(ethPrice).isZero())
  ) {
    throw new RelayerError('Unable to fetch token price', 0)
  }
  const feeCheckTx = {}
  if (Number.isFinite(feeCheckOptions.estimatedGasLimit)) {
    feeCheckTx.estimatedGasLimit = feeCheckOptions.estimatedGasLimit
  }
  if (feeCheckOptions.gasPriceOverride) {
    feeCheckTx.gasPriceOverride = feeCheckOptions.gasPriceOverride
  }
  const relayerEstimatedFee = await feeOracle.calculateWithdrawalFeeViaRelayer(
    'relayer_withdrawal_check_v4',
    feeCheckTx,
    tornadoServiceFee,
    currency,
    amount,
    decimals,
    refund,
    ethPrice,
  )
  if (toBN(relayerEstimatedFee).gt(toBN(userProvidedFee))) {
    throw new RelayerError(
      'Provided fee is not enough. Probably it is a Gas Price spike, try to resubmit.',
      0,
    )
  }
}

async function getProxyContract() {
  let proxyAddress
  if (netId === 5) {
    proxyAddress = tornadoGoerliProxy
  } else {
    proxyAddress = await resolver.resolve(torn.tornadoRouter.address)
    // Address comes from RPC, wrong one would receive the refund and gas of the relayer
    if (netId === 1 && toChecksumAddress(proxyAddress) !== tornadoRouter) {
      throw new RelayerError(`Unexpected Tornado router address: ${proxyAddress}`)
    }
  }
  const contract = new web3.eth.Contract(tornadoProxyABI, proxyAddress)

  return {
    contract,
    isOldProxy: checkOldProxy(proxyAddress),
  }
}

function checkOldProxy(address) {
  const OLD_PROXY = '0x905b63Fff465B9fFBF41DeA908CEb12478ec7601'
  return toChecksumAddress(address) === toChecksumAddress(OLD_PROXY)
}

async function checkRecipient({ data }) {
  // Checks only for default withdrawals
  if (data.type !== jobType.TORNADO_WITHDRAW) return

  const recipient = data.args[2]
  if (!isAddress(recipient)) throw new Error('Recipient address is invalid')

  const addressCode = await web3.eth.getCode(toChecksumAddress(recipient))
  if (addressCode !== '0x') throw new Error('Recipient cannot be a smart-contract, only EOA')
}

async function getTxObject({ data }) {
  if (data.type === jobType.TORNADO_WITHDRAW) {
    let { contract, isOldProxy } = await getProxyContract()

    let calldata = contract.methods.withdraw(data.contract, data.proof, ...data.args).encodeABI()

    if (isOldProxy && getInstance(data.contract).currency !== 'eth') {
      contract = new web3.eth.Contract(tornadoABI, data.contract)
      calldata = contract.methods.withdraw(data.proof, ...data.args).encodeABI()
    }

    const incompleteTx = {
      value: data.args[5],
      to: contract._address,
      data: calldata,
    }
    const [gasPriceParams, gasLimit] = await Promise.all([
      feeOracle.getGasPriceParams(),
      feeOracle.getGasLimit(incompleteTx, 'relayer_withdrawal'),
    ])
    // Oracle silently falls back to legacy gas price from third-party sites or to hardcoded one
    if (netId === 1 && !gasPriceParams.maxFeePerGas) {
      throw new RelayerError('Unable to fetch gas price', 0)
    }
    const { wei: maxGasPriceWei } = parseMaxGasPriceConfig()
    const txGasFields = { gasLimit }
    lastWithdrawalQuoteGasPrice = gasPriceParams.gasPrice || gasPriceParams.maxFeePerGas || null
    if (netId === 1 && gasPriceParams.maxFeePerGas && gasPriceParams.maxPriorityFeePerGas) {
      const priority = toBN(gasPriceParams.maxPriorityFeePerGas)
      const rawMaxFee = toBN(gasPriceParams.maxFeePerGas)
      const baseFee = rawMaxFee.gt(priority) ? rawMaxFee.sub(priority) : toBN(0)
      const reserveBps = getBaseFeeReserveBps()
      const bufferedMaxFee = baseFee
        .muln(10000 + reserveBps)
        .divn(10000)
        .add(priority)
      const cappedMaxFee = bufferedMaxFee.gt(maxGasPriceWei) ? maxGasPriceWei : bufferedMaxFee
      const cappedPriority = priority.gt(cappedMaxFee) ? cappedMaxFee : priority
      txGasFields.type = 2
      txGasFields.maxFeePerGas = '0x' + cappedMaxFee.toString(16)
      txGasFields.maxPriorityFeePerGas = '0x' + cappedPriority.toString(16)
    } else if (gasPriceParams.gasPrice || gasPriceParams.maxFeePerGas) {
      const legacyPrice = toBN(gasPriceParams.gasPrice || gasPriceParams.maxFeePerGas)
      const cappedLegacy = legacyPrice.gt(maxGasPriceWei) ? maxGasPriceWei : legacyPrice
      txGasFields.gasPrice = '0x' + cappedLegacy.toString(16)
    }

    return Object.assign(txGasFields, incompleteTx)
  }
}

async function processJob(job) {
  try {
    currentJob = job
    if (!jobType[job.data.type]) {
      throw new RelayerError(`Unknown job type: ${job.data.type}`)
    }
    await updateStatus(status.ACCEPTED)
    console.log(`Start processing a new ${job.data.type} job #${job.id}`)
    await submitTx(job)
  } catch (e) {
    console.error('processJob', e.message)
    await updateStatus(status.FAILED)
    throw new RelayerError(e.message)
  }
}

async function checkRevert(tx) {
  try {
    const txToEstimate = {
      from: (txManager && txManager.address) || rewardAccount,
      to: tx.to,
      data: tx.data,
    }
    if (tx.value !== undefined) {
      txToEstimate.value = tx.value
    }
    return await web3.eth.estimateGas(txToEstimate)
  } catch (e) {
    console.error('checkRevert estimateGas failed:', e.message)
    throw new Error('Estimation error: transaction will possibly be reverted')
  }
}

async function submitTx(job) {
  await checkRecipient(job)
  // Fee is checked against the same gas price that the transaction is sent with
  const tx = await getTxObject(job)
  await checkFee(job)
  const estimatedGas = await checkRevert(tx)
  if (job.data.type === jobType.TORNADO_WITHDRAW && netId === 1) {
    if (estimatedGas > MAX_WITHDRAWAL_GAS_LIMIT) {
      throw new RelayerError(`Estimated gas ${estimatedGas} exceeds max ${MAX_WITHDRAWAL_GAS_LIMIT}`, 0)
    }
    const baseCheckGas = Math.floor((MAINNET_GLAMSTERDAM_GAS_LIMIT * 75) / 100)
    if (Math.floor((estimatedGas * 75) / 100) > baseCheckGas) {
      await checkTornadoFee(job.data, {
        estimatedGasLimit: estimatedGas,
        gasPriceOverride: lastWithdrawalQuoteGasPrice,
      })
    }
    const targetGasLimit = Math.min(
      Math.max(Math.ceil(estimatedGas * 1.2), tx.gasLimit || 1000000),
      MAX_WITHDRAWAL_GAS_LIMIT,
    )
    tx.gasLimit = targetGasLimit
  }
  // TxManager raises gas price on resubmits and on RPC errors, keep it close to the one the fee was checked with
  const { gwei: maxGasPrice, wei: maxGasPriceWei } = parseMaxGasPriceConfig()
  txManager.config.MAX_GAS_PRICE = maxGasPrice
  if (job.data.type === jobType.TORNADO_WITHDRAW && netId === 1) {
    const bumpLimit = toBN(lastWithdrawalQuoteGasPrice)
      .muln(3)
      .add(toBN(toWei('5', 'gwei')))
    if (bumpLimit.lt(maxGasPriceWei)) txManager.config.MAX_GAS_PRICE = fromWei(bumpLimit, 'gwei')
  }
  currentTx = await txManager.createTx(tx)

  try {
    const receipt = await currentTx
      .send()
      .on('transactionHash', txHash => {
        updateTxHash(txHash)
        updateStatus(status.SENT)
      })
      .on('mined', receipt => {
        console.log('Mined in block', receipt.blockNumber)
        updateStatus(status.MINED)
      })
      .on('confirmations', updateConfirmations)

    if (receipt.status === 1) {
      await updateStatus(status.CONFIRMED)
    } else {
      throw new RelayerError('Submitted transaction failed')
    }
  } catch (e) {
    // todo this could result in duplicated error logs
    throw new RelayerError(`Revert by smart contract ${e.message}`)
  }
}

async function updateTxHash(txHash) {
  console.log(`A new successfully sent tx ${txHash}`)
  currentJob.data.txHash = txHash
  await currentJob.update(currentJob.data)
}

async function updateConfirmations(confirmations) {
  console.log(`Confirmations count ${confirmations}`)
  currentJob.data.confirmations = confirmations
  await currentJob.update(currentJob.data)
}

async function updateStatus(status) {
  console.log(`Job status updated ${status}`)
  currentJob.data.status = status
  await currentJob.update(currentJob.data)
}

async function clearErrors() {
  console.log('Errors list cleared')
  await redis.del('errors')
}

start()
