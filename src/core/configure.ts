// What this app tells the shared modules about itself. Imported first, before
// anything that reads a number or builds a client.

import {configure} from '@zvm/web/config'
import {rpcUrl} from './endpoint'
import {chainName} from './chains'

const walletChainId = Number(import.meta.env.VITE_ZVM_WALLET_CHAIN_ID)
const walletRpc = (import.meta.env.VITE_ZVM_WALLET_RPC as string | undefined)?.trim()
const walletNetworks = walletRpc && Number.isSafeInteger(walletChainId) && walletChainId > 0
  ? {[walletChainId]: {chainName: chainName(walletChainId), rpcUrl: walletRpc}}
  : {}

configure({
  empty: '-',
  rpcUrl,
  appUrl: () => (typeof window === 'undefined' ? '' : `${window.location.origin}${import.meta.env.BASE_URL.replace(/\/$/, '')}`),
  chainName,
  walletNetworks,
})
