
import dotenv from 'dotenv'
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const serverDirectory = resolve(dirname(fileURLToPath(import.meta.url)), '..')

export function validateLocalTestTarget(databaseUrl, directUrl) {
  if (!databaseUrl || databaseUrl !== directUrl) {
    throw new Error('Both database URLs must be identical local test URLs.')
  }

  const match = /^postgres(?:ql)?:\/\/pos_test:([^@/?#\\\s]+)@127\.0\.0\.1:5433\/yuva_pos_test$/.exec(databaseUrl)
  if (!match || match[1] === 'REPLACE_WITH_URL_ENCODED_PASSWORD') {
    throw new Error('Both database URLs must target pos_test at 127.0.0.1:5433/yuva_pos_test with a local password.')
  }

  let password
  try {
    password = decodeURIComponent(match[1])
  } catch {
    throw new Error('The local database password must be URL-encoded.')
  }
  if (!password || /[\u0000-\u001f\u007f]/.test(password)) {
    throw new Error('The local database password is invalid.')
  }
}

function run() {
  const command = process.argv[2]

  if (!['dev', 'migrate', 'seed'].includes(command) || process.argv.length !== 3) {
    throw new Error('Choose the local dev, migrate or seed command.')
  }

  const values = dotenv.parse(readFileSync(resolve(serverDirectory, '.env.test')))
  validateLocalTestTarget(values.DATABASE_URL, values.DIRECT_DATABASE_URL)

  if (values.NODE_ENV !== 'development') {
    throw new Error('NODE_ENV in .env.test must be development.')
  }

  if (command === 'seed') {
    const email = values.BOOTSTRAP_OWNER_EMAIL?.trim()
    const password = values.BOOTSTRAP_OWNER_PASSWORD

    if (!email || !password || password.length < 12) {
      throw new Error('Set BOOTSTRAP_OWNER_EMAIL and BOOTSTRAP_OWNER_PASSWORD (minimum 12 characters) in .env.test.')
    }
  }

  const args = command === 'dev'
    ? ['node_modules/tsx/dist/cli.mjs', 'watch', 'src/server.ts']
    : command === 'migrate'
      ? ['node_modules/prisma/build/index.js', 'migrate', 'deploy']
      : ['node_modules/tsx/dist/cli.mjs', 'prisma/seed.ts']

  const result = spawnSync(process.execPath, args, {
    cwd: serverDirectory,
    env: {
      ...process.env,
      ...values,
      DOTENV_CONFIG_PATH: resolve(serverDirectory, '.env.test'),
      DOTENV_CONFIG_OVERRIDE: '',
      DOTENV_CONFIG_DOTENV_KEY: '',
      DOTENV_KEY: '',
      SESSION_SECRET: randomBytes(32).toString('hex'),
    },
    stdio: 'inherit',
  })

  if (result.error) throw result.error
  process.exitCode = result.status ?? 1
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    run()
  } catch (error) {
    console.error(`Refusing local test command: ${error.message}`)
    process.exitCode = 1
  }
}
