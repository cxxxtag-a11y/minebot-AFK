'use strict'

// Minecraft Java 26.4.1 (779) com login por nick.
// O Mineflayer fala 1.21.11 somente com o ViaProxy local.
const net = require('node:net')
const fs = require('node:fs/promises')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { spawn, spawnSync } = require('node:child_process')
const { createHash } = require('node:crypto')
const timers = require('node:timers/promises')

const RELEASE = 'v3.5.1'
const LOCAL = '127.0.0.1'
const log = text => console.log((process.env.NODE_TEST_CONTEXT ? '[Simulação] ' : '[NPC] ') + text)

function config (env) {
  const host = (env.MC_HOST || '').trim()
  const port = (env.MC_PORT || '').trim() || '25565'
  const username = (env.MC_USERNAME || '').trim() || 'Raboot_356'
  const ipv6 = net.isIPv6(host)
  if (!ipv6 && !/^[a-z0-9][a-z0-9._-]{0,252}$/i.test(host)) {
    throw new Error('Preencha MC_HOST com o endereço real, sem http:// e sem a porta.')
  }
  if (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) {
    throw new Error('MC_PORT deve ser um número inteiro de 1 a 65535. Confira o painel do servidor.')
  }
  if (!/^[a-zA-Z0-9_]{3,16}$/.test(username)) throw new Error('Nick inválido. Use de 3 a 16 letras, números ou _.')
  return { address: (ipv6 ? '[' + host + ']' : host) + ':' + Number(port), username }
}

async function downloadProxy (directory, request = fetch) {
  const repo = 'ViaVersion/ViaProxy'
  const api = 'https://api.github.com/repos/' + repo + '/releases/tags/' + RELEASE
  const res = await request(api, {
    headers: { 'User-Agent': 'Minebot-Java', Accept: 'application/vnd.github+json' },
    signal: AbortSignal.timeout(20000)
  })
  if (!res.ok) throw new Error('Não consegui consultar o ViaProxy no GitHub. HTTP ' + res.status)
  const release = await res.json()
  const jars = release.assets.filter(a => /\.jar$/i.test(a.name) && !/java8|sources|javadoc/i.test(a.name))
  const asset = jars[0]
  if (release.tag_name !== RELEASE || jars.length !== 1 ||
      !asset.browser_download_url.startsWith('https://github.com/' + repo + '/releases/download/' + RELEASE + '/') ||
      !/^sha256:[0-9a-f]{64}$/i.test(asset.digest || '')) {
    throw new Error('A publicação oficial do ViaProxy não contém o JAR e o SHA-256 esperados.')
  }
  const file = await request(asset.browser_download_url, { signal: AbortSignal.timeout(120000) })
  if (!file.ok) throw new Error('Falha ao baixar o ViaProxy. HTTP ' + file.status)
  const bytes = Buffer.from(await file.arrayBuffer())
  const hash = 'sha256:' + createHash('sha256').update(bytes).digest('hex')
  if (hash !== asset.digest.toLowerCase()) throw new Error('O SHA-256 do ViaProxy não confere. Download descartado.')
  await fs.writeFile(join(directory, 'ViaProxy.jar'), bytes, { flag: 'wx' })
}

async function freePort () {
  const listener = net.createServer()
  return new Promise((resolve, reject) => {
    listener.once('error', reject)
    listener.listen(0, LOCAL, () => {
      const port = listener.address().port
      listener.close(() => resolve(port))
    })
  })
}

function proxyConfig (address, port) {
  return [
    'bind-address: ' + JSON.stringify(LOCAL + ':' + port),
    'target-address: ' + JSON.stringify(address),
    'target-version: "26.4.1"',
    'proxy-online-mode: false',
    'auth-method: NONE',
    ''
  ].join('\n')
}

async function waitForProxy (port, signal) {
  for (let i = 0; i < 120; i++) {
    signal.throwIfAborted()
    const ready = await new Promise(resolve => {
      const socket = net.connect(port, LOCAL)
      const finish = result => { socket.destroy(); resolve(result) }
      socket.once('connect', () => finish(true))
      socket.once('error', () => finish(false))
      socket.setTimeout(500, () => finish(false))
    })
    if (ready) return
    await timers.setTimeout(500, undefined, { signal })
  }
  throw new Error('O ViaProxy não abriu a porta local. Consulte as mensagens do Java acima.')
}

async function activity (bot, signal) {
  const block = bot.findBlock({ matching: bot.registry.blocksByName.chest.id, maxDistance: 5 })
  if (block) {
    const chest = await bot.openChest(block)
    if (signal.aborted) return
    await timers.setTimeout(2000, undefined, { signal })
    if (!signal.aborted) chest.close()
  }
  await timers.setTimeout(1000, undefined, { signal })
  bot.setControlState('jump', true)
  try {
    await timers.setTimeout(500, undefined, { signal })
  } finally {
    if (!signal.aborted) bot.setControlState('jump', false)
  }
}

function session (createBot, options, signal, testOnly) {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const bot = createBot(options)
    const current = new AbortController()
    let interval, error
    let spawned = false
    let busy = false
    const timeout = setTimeout(() => finish(new Error('O bot não apareceu em 45 segundos. Confira o endereço, a porta e a versão.')), 45000)
    const stop = () => finish(signal.reason)
    function finish (failure, ended = false) {
      if (current.signal.aborted) return
      current.abort()
      clearTimeout(timeout)
      clearInterval(interval)
      signal.removeEventListener('abort', stop)
      const complete = () => failure ? reject(failure) : resolve(spawned)
      if (ended) return complete()
      // Deixe o cliente fechar a conexão antes de desligar o processo Java.
      const grace = setTimeout(complete, 3000)
      bot.once('end', () => {
        clearTimeout(grace)
        complete()
      })
      try { bot.quit('Encerrando') } catch { bot.end?.('Encerrando') }
    }
    signal.addEventListener('abort', stop, { once: true })
    bot.on('error', err => {
      error = err
      if (/unsupported|unknown protocol|minecraftVersion|outdated|wrong version/i.test(err.message)) finish(err)
    })
    bot.once('kicked', reason => {
      const text = typeof reason === 'string' ? reason : JSON.stringify(reason)
      finish(new Error('O servidor recusou ou encerrou a sessão. Motivo recebido: ' + text))
    })
    bot.once('end', reason => {
      if (current.signal.aborted) return
      const message = error?.message || reason || 'socketClosed'
      log('Conexão encerrada. ' + message)
      finish(testOnly ? new Error('Teste interrompido antes de aparecer no mapa. ' + message) : null, true)
    })
    bot.once('spawn', () => {
      if (current.signal.aborted) return
      clearTimeout(timeout)
      spawned = true
      if (testOnly) {
        log('TESTE OK — o bot apareceu no mapa e vai sair agora.')
        return finish()
      }
      log('O bot apareceu no mapa. Rotina ativa a cada 45 segundos.')
      interval = setInterval(async () => {
        if (busy || !bot.entity || current.signal.aborted) return
        busy = true
        try { await activity(bot, current.signal) } catch (err) {
          if (!current.signal.aborted) log('Falha na rotina. ' + err.message)
        } finally { busy = false }
      }, 45000)
    })
  })
}

async function runBot (createBot, username, port, signal, testOnly) {
  let failures = 0
  while (true) {
    const entered = await session(createBot, {
      host: LOCAL, port, username, auth: 'offline', version: '1.21.11', logErrors: false
    }, signal, testOnly)
    if (testOnly) return
    failures = entered ? 0 : failures + 1
    if (failures >= 3) throw new Error('Três conexões seguidas sem entrar no mapa. Confira o destino e os registros do ViaProxy.')
    log('Nova tentativa em 25 segundos.')
    await timers.setTimeout(25000, undefined, { signal })
  }
}

async function main () {
  const { address, username } = config(process.env)
  if (process.argv.includes('--check-config')) return log('Endereço, porta e nick em formato válido.')
  const java = spawnSync('java', ['-version'], { encoding: 'utf8', windowsHide: true })
  const major = Number(/version "(\d+)/.exec(java.stderr || java.stdout || '')?.[1])
  if (!(major >= 21)) throw new Error('Use Java 21 ou mais recente. Confira java -version no terminal.')
  const { createBot } = require('mineflayer')
  const dir = await fs.mkdtemp(join(tmpdir(), 'minebot-'))
  const controller = new AbortController()
  const stop = () => controller.abort(new Error('Execução interrompida.'))
  let proc, closed
  try {
    log('Preparando ViaProxy ' + RELEASE + ' para Minecraft Java 26.4.1.')
    await downloadProxy(dir)
    const port = await freePort()
    await fs.writeFile(join(dir, 'viaproxy.yml'), proxyConfig(address, port))
    proc = spawn('java', ['-Djava.awt.headless=true', '-jar', 'ViaProxy.jar', 'config', 'viaproxy.yml'], {
      cwd: dir, windowsHide: true, stdio: ['pipe', 'inherit', 'inherit']
    })
    proc.on('error', err => controller.abort(err))
    closed = new Promise(resolve => proc.once('close', code => {
      controller.abort(new Error('O ViaProxy parou. Código de saída ' + code + '. Confira o log do Java.'))
      resolve()
    }))
    process.once('SIGINT', stop)
    process.once('SIGTERM', stop)
    await waitForProxy(port, controller.signal)
    log('ViaProxy pronto. Conectando com o nick ' + username + '.')
    await runBot(createBot, username, port, controller.signal, process.argv.includes('--test'))
  } catch (err) {
    if (controller.signal.reason?.message === 'Execução interrompida.') return log('Execução interrompida.')
    throw controller.signal.reason || err
  } finally {
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
    if (proc && proc.exitCode === null && proc.signalCode === null) {
      proc.kill()
      const force = setTimeout(() => proc.kill('SIGKILL'), 5000)
      await closed
      clearTimeout(force)
    }
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 })
  }
}

if (require.main === module) {
  main().catch(err => {
    console.error('[NPC] ' + err.message + (err.cause?.message ? ' — ' + err.cause.message : ''))
    process.exitCode = 1
  })
}
module.exports = { config, proxyConfig, downloadProxy, freePort, waitForProxy, session, runBot }
