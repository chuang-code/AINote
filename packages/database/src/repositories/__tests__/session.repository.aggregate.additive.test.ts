import { describe, expect, it } from 'vitest'
import { createClient } from '@libsql/client'
import { drizzle } from 'drizzle-orm/libsql'
import { SessionRepository } from '../session.repository'
import type { AppDatabase } from '../../types'

async function createTestSqliteDb() {
  const client = createClient({ url: ':memory:' })

  await client.execute(`
    CREATE TABLE agent_sessions (
      id TEXT PRIMARY KEY NOT NULL,
      title TEXT NOT NULL DEFAULT '',
      vault_id TEXT NOT NULL,
      assistant_id TEXT,
      is_pinned INTEGER NOT NULL DEFAULT 0,
      system_prompt TEXT,
      mounted_notebook_ids TEXT NOT NULL DEFAULT '',
      instruction_state TEXT,
      provider_id TEXT NOT NULL DEFAULT 'openai',
      model_id TEXT NOT NULL DEFAULT 'gpt-4o',
      total_input_tokens INTEGER NOT NULL DEFAULT 0,
      total_output_tokens INTEGER NOT NULL DEFAULT 0,
      total_cache_read_input_tokens INTEGER NOT NULL DEFAULT 0,
      total_cache_write_input_tokens INTEGER NOT NULL DEFAULT 0,
      total_cost_micros INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL DEFAULT 1,
      updated_at INTEGER NOT NULL DEFAULT 1
    )
  `)
  await client.execute(`
    CREATE TABLE agent_messages (
      id TEXT PRIMARY KEY NOT NULL,
      session_id TEXT NOT NULL,
      role TEXT NOT NULL,
      is_summary INTEGER NOT NULL DEFAULT 0,
      ask_id TEXT,
      provider_id TEXT,
      model_id TEXT,
      order_index INTEGER NOT NULL,
      input_tokens INTEGER,
      output_tokens INTEGER,
      cache_read_input_tokens INTEGER,
      cache_write_input_tokens INTEGER,
      cost_micros INTEGER,
      created_at INTEGER NOT NULL DEFAULT 1
    )
  `)
  await client.execute(`
    CREATE TABLE agent_parts (
      id TEXT PRIMARY KEY NOT NULL,
      message_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      type TEXT NOT NULL,
      data TEXT,
      created_at INTEGER NOT NULL DEFAULT 1
    )
  `)
  await client.execute(`
    CREATE TABLE compression_snapshots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      summary_text TEXT NOT NULL,
      covered_up_to_message_id TEXT NOT NULL,
      tail_start_message_id TEXT,
      message_count INTEGER NOT NULL,
      token_count INTEGER,
      created_at INTEGER NOT NULL DEFAULT 1
    )
  `)

  const db = drizzle(client) as unknown as AppDatabase
  return { client, db, repo: new SessionRepository(db) }
}

async function messageIds(client: ReturnType<typeof createClient>, sessionId: string) {
  const res = await client.execute({
    sql: 'SELECT id FROM agent_messages WHERE session_id = ? ORDER BY order_index ASC',
    args: [sessionId]
  })
  return res.rows.map((r) => String(r.id))
}

describe('SessionRepository.upsertAggregate 只补不删模式', () => {
  it('文件落后于库时不删除库里已存在的消息', async () => {
    const { client, repo } = await createTestSqliteDb()
    await client.execute({
      sql: `INSERT INTO agent_sessions (id, title, vault_id, created_at, updated_at)
            VALUES ('s1', '同步验证', 'v1', 1, 1)`,
      args: []
    })
    // 模拟「消息刚落库、磁盘文件还没写回」：库里已有用户消息
    await client.execute({
      sql: `INSERT INTO agent_messages (id, session_id, role, order_index, created_at)
            VALUES ('m-local', 's1', 'user', 1, 100)`,
      args: []
    })
    await client.execute({
      sql: `INSERT INTO agent_parts (id, message_id, session_id, type, data, created_at)
            VALUES ('p-local', 'm-local', 's1', 'text', '{"text":"刚落库的消息"}', 100)`,
      args: []
    })

    // 磁盘文件内容更旧：没有这条用户消息，但有更早的一条助手消息
    await repo.upsertAggregate(
      {
        session: { id: 's1', vaultId: 'v1', title: '同步验证', providerId: 'openai', modelId: 'gpt-4o' },
        messages: [
          {
            id: 'm-old',
            sessionId: 's1',
            role: 'assistant',
            orderIndex: 0,
            createdAt: 50,
            parts: [{ id: 'p-old', messageId: 'm-old', sessionId: 's1', type: 'text', data: '{"text":"旧内容"}' }]
          }
        ]
      },
      { deleteMissingMessages: false }
    )

    const ids = await messageIds(client, 's1')
    expect(ids).toContain('m-local')
    expect(ids).toContain('m-old')
  })

  it('默认模式仍然按文件为准删除库里多出来的消息', async () => {
    const { client, repo } = await createTestSqliteDb()
    await client.execute({
      sql: `INSERT INTO agent_sessions (id, title, vault_id, created_at, updated_at)
            VALUES ('s1', '同步验证', 'v1', 1, 1)`,
      args: []
    })
    await client.execute({
      sql: `INSERT INTO agent_messages (id, session_id, role, order_index, created_at)
            VALUES ('m-local', 's1', 'user', 1, 100)`,
      args: []
    })

    await repo.upsertAggregate({
      session: { id: 's1', vaultId: 'v1', title: '同步验证', providerId: 'openai', modelId: 'gpt-4o' },
      messages: [
        {
          id: 'm-old',
          sessionId: 's1',
          role: 'assistant',
          orderIndex: 0,
          createdAt: 50,
          parts: []
        }
      ]
    })

    const ids = await messageIds(client, 's1')
    expect(ids).toContain('m-old')
    expect(ids).not.toContain('m-local')
  })
})
