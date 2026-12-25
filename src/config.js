require('dotenv').config()

const tornConfig = require('@tornado/tornado-config')

// No default RPC: a public endpoint can disappear or change its owner, as api.securerpc.com from the old .env.example did
for (const name of ['HTTP_RPC_URL', 'ORACLE_RPC_URL']) {
  const url = process.env[name]
  if (!url || /securerpc\.com/i.test(url)) {
    throw new Error(`Set ${name} in .env to an RPC endpoint you trust`)
  }
}

module.exports = {
  netId: Number(process.env.NET_ID) || 1,
  redisUrl: process.env.REDIS_URL || 'redis://127.0.0.1:6379',
  httpRpcUrl: process.env.HTTP_RPC_URL,
  oracleRpcUrl: process.env.ORACLE_RPC_URL,
  aggregatorAddress: process.env.AGGREGATOR,
  privateKey: process.env.PRIVATE_KEY,
  instances: tornConfig.instances,
  torn: tornConfig,
  port: process.env.APP_PORT || 8000,
  tornadoServiceFee: Number(process.env.REGULAR_TORNADO_WITHDRAW_FEE),
  rewardAccount: process.env.REWARD_ACCOUNT,
  governanceAddress: '0x5efda50f22d34F262c29268506C5Fa42cB56A1Ce',
  tornadoGoerliProxy: '0x454d870a72e29d5E5697f635128D18077BD04C60',
  tornadoRouter: '0xd90e2f925DA726b50C4Ed8D0Fb90Ad053324F31b',
  minimumBalance: '500000000000000000',
  baseFeeReserve: Number(process.env.BASE_FEE_RESERVE_PERCENTAGE),
}
