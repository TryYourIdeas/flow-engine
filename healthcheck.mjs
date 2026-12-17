// Container health: the HTTP endpoint answers AND the database accepts a query.
import pg from 'pg'

const port = process.env.PORT || 4000
const client = new pg.Client({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 3000 })
try {
  const response = await fetch(`http://127.0.0.1:${port}/health`)
  if (!response.ok) throw new Error(`/health answered ${response.status}`)
  await client.connect()
  await client.query('select 1')
  await client.end()
} catch (error) {
  console.error(error.message)
  process.exit(1)
}
