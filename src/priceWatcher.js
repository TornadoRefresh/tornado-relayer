const { setSafeInterval, RelayerError, logRelayerError } = require('./utils')
const { redis } = require('./modules/redis')
const { TokenPriceOracle } = require('@tornado/tornado-oracles')
const { oracleRpcUrl } = require('./config')

// Without default prices: the ones in the library are from 2023
const priceOracle = new TokenPriceOracle(oracleRpcUrl, undefined, {})

async function main() {
  try {
    const ethPrices = await priceOracle.fetchPrices()
    if (Object.keys(ethPrices).length < priceOracle.tokens.length) {
      throw new RelayerError('Unable to fetch token prices', 0)
    }
    await redis.hmset('prices', ethPrices)
    await redis.expire('prices', 10 * 60) // do not accept withdrawals with an outdated price
    console.log('Wrote following prices to redis', ethPrices)
  } catch (e) {
    await logRelayerError(redis, e)
    console.error('priceWatcher error', e)
  }
}

redis.del('prices').catch(console.error) // prices saved before the restart may be outdated and have no expiration
setSafeInterval(main, 30 * 1000)
