// magpie plugin entry: one plugin function returning the AgentScope hooks.
//
// Exports: only the default plugin function and a plain object of helpers for
// tests — magpie treats every exported function as a plugin entry.

import { createPlugin, beijingDate, readOptions, PROVIDER, NAME } from "./src/plugin.mjs"

export default async function AgentscopePlugin(input, options) {
  return createPlugin(input, options)
}

export const testables = { createPlugin, beijingDate, readOptions, PROVIDER, NAME }
