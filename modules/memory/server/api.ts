/**
 * What memory publishes to code outside its process, where its capabilities are not loaded: a
 * hook of another module reads a member's open threads from the index file every thread write
 * keeps. Another module imports these from here and nothing else of memory.
 */
export { readThreadIndex, threadIndexPath } from './threadIndex.js'
export type { ThreadJson } from './thread.js'
