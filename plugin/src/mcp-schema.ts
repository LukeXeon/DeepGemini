/**
 * Normalizes arbitrary JSON Schema definitions (including third-party DSH plugin tools)
 * into the strict subset accepted by Gemini.app's `RegisterDevice` RPC.
 *
 * Unsupported keywords (`$schema`, `additionalProperties`, `anyOf`, `oneOf`, `allOf`,
 * `const`, `not`, `$defs`, `$ref`) or empty `{}` property schemas can cause Google's
 * server-side `RegisterDevice` RPC to reject tool registration with `code=13`.
 */

const ALLOWED_TYPES = new Set(['string', 'number', 'integer', 'boolean', 'object', 'array'])
const MAX_SCHEMA_DEPTH = 16

type JsonRecord = Record<string, unknown>

function isRecord(v: unknown): v is JsonRecord {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v)
}

function isScalarEnumValue(v: unknown): v is string | number | boolean {
  return typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v)) || typeof v === 'boolean'
}

function inferPrimitiveType(val: unknown): string {
  if (typeof val === 'number') return Number.isInteger(val) ? 'integer' : 'number'
  if (typeof val === 'boolean') return 'boolean'
  return 'string'
}

function matchesSchemaType(val: unknown, schemaType: string): boolean {
  if (schemaType === 'string') return typeof val === 'string'
  if (schemaType === 'boolean') return typeof val === 'boolean'
  if (schemaType === 'integer') return typeof val === 'number' && Number.isInteger(val)
  if (schemaType === 'number') return typeof val === 'number' && Number.isFinite(val)
  return false
}

function isNullBranch(branch: unknown): boolean {
  if (!isRecord(branch)) return false
  return branch.type === 'null' || ('const' in branch && branch.const === null)
}

function extractConstOrEnum(branch: JsonRecord): Array<string | number | boolean> | null {
  if ('const' in branch && isScalarEnumValue(branch.const)) {
    return [branch.const]
  }
  if (Array.isArray(branch.enum)) {
    const vals = branch.enum.filter(isScalarEnumValue)
    if (vals.length > 0) return vals
  }
  return null
}

function normalizeType(rawType: unknown): string | undefined {
  if (typeof rawType === 'string' && ALLOWED_TYPES.has(rawType)) {
    return rawType
  }
  if (Array.isArray(rawType)) {
    for (const entry of rawType) {
      if (typeof entry === 'string' && ALLOWED_TYPES.has(entry)) {
        return entry
      }
    }
  }
  return undefined
}

function sanitizeSchemaNode(node: unknown, depth: number, seen: WeakSet<object>): JsonRecord {
  if (!isRecord(node) || depth > MAX_SCHEMA_DEPTH || seen.has(node)) {
    return { type: 'string' }
  }
  seen.add(node)
  try {
    const parentDesc = typeof node.description === 'string' && node.description.trim().length > 0
      ? node.description
      : undefined

    // Collapse `anyOf` / `oneOf` unions (e.g. Zod nullable or literal unions) into a single schema.
    const unionBranches = Array.isArray(node.anyOf)
      ? node.anyOf
      : Array.isArray(node.oneOf)
        ? node.oneOf
        : undefined
    if (unionBranches && !isRecord(node.properties) && node.items === undefined) {
      const nonNull = unionBranches.filter(b => isRecord(b) && !isNullBranch(b)) as JsonRecord[]
      if (nonNull.length > 0) {
        const literalSets = nonNull.map(extractConstOrEnum)
        if (literalSets.every((s): s is Array<string | number | boolean> => s !== null)) {
          const merged = [...new Set(literalSets.flat())]
          const types = new Set(merged.map(inferPrimitiveType))
          const unifiedType = types.size === 1
            ? [...types][0]
            : (types.size === 2 && types.has('integer') && types.has('number') ? 'number' : undefined)
          if (unifiedType) {
            return {
              type: unifiedType,
              enum: merged,
              ...(parentDesc ? { description: parentDesc } : {}),
              ...(matchesSchemaType(node.default, unifiedType) ? { default: node.default } : {}),
            }
          }
        }
        const chosen = sanitizeSchemaNode(nonNull[0], depth + 1, seen)
        if (parentDesc && typeof chosen.description !== 'string') {
          chosen.description = parentDesc
        }
        if (
          !('default' in chosen)
          && typeof chosen.type === 'string'
          && matchesSchemaType(node.default, chosen.type)
        ) {
          chosen.default = node.default
        }
        return chosen
      }
    }

    // Merge `allOf` branches into a single object schema when possible.
    if (Array.isArray(node.allOf) && node.allOf.length > 0) {
      const mergedProps: JsonRecord = isRecord(node.properties) ? { ...node.properties } : {}
      const mergedReq: string[] = Array.isArray(node.required)
        ? node.required.filter((k): k is string => typeof k === 'string')
        : []
      let fallbackBranch: JsonRecord | undefined
      for (const branch of node.allOf) {
        if (!isRecord(branch)) continue
        if (!fallbackBranch) fallbackBranch = branch
        if (isRecord(branch.properties)) {
          Object.assign(mergedProps, branch.properties)
        }
        if (Array.isArray(branch.required)) {
          for (const k of branch.required) {
            if (typeof k === 'string') mergedReq.push(k)
          }
        }
      }
      if (Object.keys(mergedProps).length > 0) {
        return sanitizeSchemaNode({
          type: 'object',
          ...(parentDesc ? { description: parentDesc } : {}),
          properties: mergedProps,
          required: [...new Set(mergedReq)],
        }, depth + 1, seen)
      }
      if (fallbackBranch) {
        const chosen = sanitizeSchemaNode(fallbackBranch, depth + 1, seen)
        if (parentDesc && typeof chosen.description !== 'string') {
          chosen.description = parentDesc
        }
        return chosen
      }
    }

    let type = normalizeType(node.type)
    let enumVals: Array<string | number | boolean> | undefined
    if ('const' in node && isScalarEnumValue(node.const)) {
      enumVals = [node.const]
      type ??= inferPrimitiveType(node.const)
    } else if (Array.isArray(node.enum)) {
      const filtered = [...new Set(node.enum.filter(isScalarEnumValue))]
      if (filtered.length > 0) {
        enumVals = filtered
        type ??= inferPrimitiveType(filtered[0])
      }
    }

    let properties: JsonRecord | undefined
    if (isRecord(node.properties)) {
      properties = {}
      for (const [key, propSchema] of Object.entries(node.properties)) {
        properties[key] = sanitizeSchemaNode(propSchema, depth + 1, seen)
      }
      type ??= 'object'
    }

    let items: JsonRecord | undefined
    if (node.items !== undefined) {
      const rawItem = Array.isArray(node.items) ? node.items[0] : node.items
      items = sanitizeSchemaNode(rawItem, depth + 1, seen)
      type ??= 'array'
    }

    type ??= 'string'

    const out: JsonRecord = { type }
    if (parentDesc) {
      out.description = parentDesc
    }
    if (enumVals && (type === 'string' || type === 'number' || type === 'integer' || type === 'boolean')) {
      const compatible = enumVals.filter(v => matchesSchemaType(v, type))
      if (compatible.length > 0) {
        out.enum = compatible
      }
    }
    if (type === 'number' || type === 'integer') {
      if (typeof node.minimum === 'number' && Number.isFinite(node.minimum)) {
        out.minimum = node.minimum
      }
      if (typeof node.maximum === 'number' && Number.isFinite(node.maximum)) {
        out.maximum = node.maximum
      }
    }
    if (matchesSchemaType(node.default, type)) {
      out.default = node.default
    }
    if (type === 'array') {
      out.items = items ?? { type: 'string' }
    }
    if (type === 'object') {
      out.properties = properties ?? {}
      if (Array.isArray(node.required)) {
        const propKeys = new Set(Object.keys(out.properties as JsonRecord))
        const req = [...new Set(
          node.required.filter((k): k is string => typeof k === 'string' && propKeys.has(k)),
        )]
        if (req.length > 0) {
          out.required = req
        }
      }
    }
    return out
  } finally {
    seen.delete(node)
  }
}

/**
 * Sanitizes a tool's top-level `inputSchema` into a Gemini-compatible object schema.
 */
export function sanitizeMcpInputSchema(raw: unknown): {
  type: 'object'
  properties: Record<string, unknown>
  required: string[]
} {
  const seen = new WeakSet<object>()
  const normalized = sanitizeSchemaNode(
    isRecord(raw) ? { ...raw, type: 'object' } : { type: 'object', properties: {} },
    0,
    seen,
  )
  const properties = isRecord(normalized.properties) ? normalized.properties : {}
  const required = Array.isArray(normalized.required)
    ? normalized.required.filter((k): k is string => typeof k === 'string')
    : []
  return {
    type: 'object',
    properties,
    required,
  }
}
