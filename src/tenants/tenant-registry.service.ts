import { Injectable } from '@nestjs/common';
import { asc, eq } from 'drizzle-orm';
import type { createDb } from '../db/client';
import { tenants } from '../db/schema/public';

@Injectable()
export class TenantRegistryService {
  constructor(private readonly db: ReturnType<typeof createDb>['db']) {}

  async listTenantSchemas(): Promise<string[]> {
    const rows = await this.db
      .select({ schemaName: tenants.schemaName })
      .from(tenants)
      .orderBy(asc(tenants.schemaName));
    return rows.map((r) => r.schemaName);
  }

  /** The tenant's slug, which is its tenant id in iam. */
  async findSlug(schemaName: string): Promise<string | null> {
    const [row] = await this.db
      .select({ slug: tenants.slug })
      .from(tenants)
      .where(eq(tenants.schemaName, schemaName));
    return row?.slug ?? null;
  }
}
