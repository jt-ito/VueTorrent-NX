import { acceptHMRUpdate, defineStore } from 'pinia'
import { computed, reactive, ref, shallowRef, watch } from 'vue'
import { useAppStore } from './app'
import { useAppLogStore } from './appLogs'
import { usePreferenceStore } from './preferences'
import { useVueTorrentStore } from './vuetorrent'
import { useDialogStore } from './dialog'
import { createLimiter, extractMagnetHash, NO_EXTENSION, normalizeExtension } from '@/utils/helpers'
import { FilePriority, FilterState } from '@/constants/qbit'
import { StopCondition } from '@/constants/qbit/AppPreferences'
import { TorrentState as QbitTorrentState } from '@/constants/qbit/TorrentState'
import qbit from '@/services/qbit'
import { AddTorrentParams } from '@/types/qbit/models'
import { TorrentFile } from '@/types/qbit/models'
import { AddTorrentPayload } from '@/types/qbit/payloads'

export { normalizeExtension }

/** How long (ms) to wait for magnet metadata before timing out */
const METADATA_TIMEOUT_MS = 60_000
/** How often (ms) to poll torrent state while waiting for metadata */
const METADATA_POLL_MS = 1_000
/** How long a torrent added by something else may take to get its metadata before we stop watching for it */
const EXTERNAL_METADATA_TIMEOUT_MS = 30 * 60_000
/** How many torrents may have their files fetched and updated at the same moment */
const EXTERNAL_NETWORK_CONCURRENCY = 4

// Loaded on first use (and then reused): the torrents store imports this one, so it can't be imported up front
let torrentsStoreModule: Promise<typeof import('./torrents')> | undefined
const loadTorrentsStoreModule = () => (torrentsStoreModule ??= import('./torrents'))

/**
 * Returns the file indexes from `files` that match any of `blockedExts` (pre-normalized).
 */
export function getBlockedFileIds(files: TorrentFile[], blockedExts: string[]): number[] {
  if (blockedExts.length === 0) return []
  const extSet = new Set(blockedExts.map(normalizeExtension).filter(Boolean))
  return files
    .filter(f => {
      const namePart = f.name.replace(/\\/g, '/').split('/').pop() ?? f.name
      const dotIdx = namePart.lastIndexOf('.')
      if (dotIdx === -1) return extSet.has(NO_EXTENSION)
      return extSet.has(namePart.slice(dotIdx).toLowerCase())
    })
    .map(f => f.index)
}

export const useAddTorrentStore = defineStore(
  'addTorrents',
  () => {
    const preferenceStore = usePreferenceStore()
    const appStore = useAppStore()
    const vueTorrentStore = useVueTorrentStore()

    const isFirstInit = ref(true)
    const isFirstFullSync = ref(true)

    const files = shallowRef<File[]>([])
    const urls = ref<string>('')

    const form = reactive<
      Partial<{
        cookie: string
        firstLastPiecePrio: boolean
        rename: string
        sequentialDownload: boolean
      }>
    >({})
    const addTorrentParams = reactive<AddTorrentParams>({})

    const pendingTorrentsCount = computed(() => files.value.length + urls.value.split('\n').filter(url => url.trim() !== '').length)

    function pushTorrentToQueue(torrentDescriptor: File | string) {
      initForm()
      if (torrentDescriptor instanceof File) {
        files.value.push(torrentDescriptor)
      } else {
        if (urls.value !== '') {
          urls.value += '\n'
        }
        urls.value += torrentDescriptor
      }
    }

    function initForm() {
      if (isFirstInit.value) {
        isFirstInit.value = false
        resetForm()
      }
    }

    function resetForm() {
      urls.value = ''
      files.value = []

      form.cookie = undefined
      form.firstLastPiecePrio = false
      form.rename = undefined
      form.sequentialDownload = false

      addTorrentParams.add_to_top_of_queue = preferenceStore.preferences!.add_to_top_of_queue
      addTorrentParams.category = undefined
      addTorrentParams.content_layout = preferenceStore.preferences!.torrent_content_layout
      addTorrentParams.download_limit = undefined
      addTorrentParams.download_path = preferenceStore.preferences!.temp_path_enabled ? preferenceStore.preferences!.temp_path : undefined
      addTorrentParams.forced = undefined
      addTorrentParams.inactive_seeding_time_limit = undefined
      addTorrentParams.ratio_limit = undefined
      addTorrentParams.save_path = preferenceStore.preferences!.save_path
      addTorrentParams.seeding_time_limit = undefined
      addTorrentParams.skip_checking = false
      addTorrentParams.stop_condition = preferenceStore.preferences!.torrent_stop_condition
      addTorrentParams.stopped = preferenceStore.preferences!.add_stopped_enabled ?? preferenceStore.preferences!.start_paused_enabled
      addTorrentParams.tags = undefined
      addTorrentParams.upload_limit = undefined
      addTorrentParams.use_auto_tmm = preferenceStore.preferences!.auto_tmm_enabled
      addTorrentParams.use_download_path = preferenceStore.preferences!.temp_path_enabled
    }

    /**
     * Add a torrent in stopped/paused state, poll until metadata is available,
     * then return the hash. Returns null on timeout or if hash detection fails.
     *
     * Uses before/after diff of getTorrents() since the WebAPI addTorrents endpoint
     * returns "Ok." with no hash in the response body.
     */
    const activeLocalAdds = ref(0)
    const deferredExternalHashes = ref<Set<string>>(new Set())
    watch(deferredExternalHashes, (val: any) => {
      if (!(val instanceof Set)) {
        deferredExternalHashes.value = new Set(Array.isArray(val) ? val : Object.keys(val || {}))
      }
    }, { immediate: true, deep: false })

    async function addTorrentStopped(torrentFiles: File[], torrentUrls: string, payload: AddTorrentPayload): Promise<string | null> {
      activeLocalAdds.value++
      try {
        // 1. For magnets, parse the hash directly from the URI to avoid diffing entirely
        let magnetHash: string | null = null
        if (torrentFiles.length === 0 && torrentUrls) {
          magnetHash = extractMagnetHash(torrentUrls)
        }

      // 2. Snapshot existing state for .torrent file diffing
      const beforeTime = Math.floor(Date.now() / 1000) - 2
      let torrentName: string | null = null
      if (torrentFiles.length > 0) {
        torrentName = torrentFiles[0].name.replace(/\.torrent$/i, '')
      }
      
      const existing = await qbit.getTorrents()
      const existingHashes = new Set(existing.map(t => t.infohash_v1 || '').filter(Boolean))

      // 3. Send add with stopped + MetadataReceived stop-condition (or paused fallback)
      const isMagnet = torrentFiles.length === 0
      const stoppedPayload: AddTorrentPayload = {
        ...payload,
        stopped: isMagnet ? false : true,
        paused: isMagnet ? false : true,
        stopCondition: appStore.isFeatureAvailable('4.5.0') && isMagnet ? StopCondition.METADATA_RECEIVED : undefined,
        tags: payload.tags ? `${payload.tags},vt-predownload` : 'vt-predownload', // Tag for cleanup
      }
      await qbit.addTorrents(torrentFiles, torrentUrls, stoppedPayload)

      // 4. Return immediately if it was a magnet and we extracted the hash
      if (magnetHash) return magnetHash

        // 5. Poll to find the new hash for .torrent files (tightly scoped to recently added)
        const deadline = Date.now() + 5_000
        while (Date.now() < deadline) {
          await new Promise(r => setTimeout(r, 500))
          const current = await qbit.getTorrents()
          const candidates = current.filter(t => 
            t.infohash_v1 && 
            !existingHashes.has(t.infohash_v1) && 
            t.added_on >= beforeTime
          )

          if (candidates.length === 1) {
            return candidates[0].infohash_v1 || candidates[0].hash || null
          } else if (candidates.length > 1) {
            // Disambiguate by name if possible (normalized substring)
            if (torrentName) {
              const normalizedTarget = torrentName.toLowerCase().replace(/[^a-z0-9]/g, '')
              const match = candidates.find(t => {
                const normName = t.name.toLowerCase().replace(/[^a-z0-9]/g, '')
                return normName.includes(normalizedTarget) || normalizedTarget.includes(normName)
              })
              if (match) return match.infohash_v1 || match.hash || null
            }
            // Fallback to the newest one
            const newest = candidates.sort((a, b) => b.added_on - a.added_on)[0]
            return newest.infohash_v1 || newest.hash || null
          }
        }
        return null
      } finally {
        setTimeout(() => {
          activeLocalAdds.value--
        }, 2000)
      }
    }

    /**
     * Wait for a torrent to leave the "downloading metadata" state.
     * Returns true when ready, false on timeout or cancellation.
     * `onProgress` is called each poll tick with elapsed ms.
     * `cancelRef` can be set to true externally to abort the wait.
     */
    async function waitForMetadata(hash: string, cancelRef: { value: boolean }, onProgress?: (elapsedMs: number) => void): Promise<boolean> {
      const start = Date.now()
      const metaStates: string[] = [QbitTorrentState.META_DL, QbitTorrentState.FORCED_META_DL]

      while (Date.now() - start < METADATA_TIMEOUT_MS) {
        if (cancelRef.value) return false
        await new Promise(r => setTimeout(r, METADATA_POLL_MS))
        if (cancelRef.value) return false

        try {
          const torrents = await qbit.getTorrents({ hashes: hash })
          if (torrents.length === 0) return false // torrent was deleted externally

          const t = torrents[0]
          // qBit 5+ has explicit has_metadata flag; older: check state
          const hasMeta = t.has_metadata !== undefined ? t.has_metadata : !metaStates.includes(t.state)
          if (hasMeta) return true
        } catch {
          // transient network error — keep polling
        }

        onProgress?.(Date.now() - start)
      }
      return false
    }

    /**
     * Poll until files are populated for a torrent (up to timeoutMs).
     */
    async function waitForFiles(hash: string, timeoutMs: number = 10_000): Promise<TorrentFile[]> {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        try {
          const files = await qbit.getTorrentFiles(hash)
          if (files && files.length > 0) return files
        } catch {
          // transient network error
        }
        await new Promise(r => setTimeout(r, 500))
      }
      return []
    }

    /**
     * Resume a torrent, handling qBit 4 vs 5 API difference.
     */
    async function resumeTorrent(hash: string) {
      if (appStore.isFeatureAvailable('5')) {
        await qbit.startTorrents([hash])
      } else {
        await qbit.resumeTorrents([hash])
      }
    }

    /**
     * Apply the extension blocklist silently: set priority 0 for matching files.
     * Used both in the picker (pre-fill unchecked state) and in silent background mode.
     */
    async function applyExtensionBlocklist(hash: string, torrentFiles: TorrentFile[], blockedExts?: string[]): Promise<number[]> {
      const extsToBlock = blockedExts ?? vueTorrentStore.allBlockedExtensions
      const blocked = getBlockedFileIds(torrentFiles, extsToBlock)
      if (blocked.length > 0) {
        await qbit.setTorrentFilePriority(hash, blocked, FilePriority.DO_NOT_DOWNLOAD)
        useAppLogStore().add('info', 'exclusions', `Deselected ${blocked.length} excluded file(s) in torrent ${hash.slice(0, 8)} (${extsToBlock.join(', ')})`)
      }
      return blocked
    }

    const pendingPickerHashes = ref<Set<string>>(new Set())
    watch(pendingPickerHashes, (val: any) => {
      if (!(val instanceof Set)) {
        pendingPickerHashes.value = new Set(Array.isArray(val) ? val : Object.keys(val || {}))
      }
    }, { immediate: true, deep: false })
    
    const processedExternalHashes = ref<string[]>([])
    const currentlyProcessingExternalHashes = ref<Set<string>>(new Set())

    const limitNetwork = createLimiter(EXTERNAL_NETWORK_CONCURRENCY)

    /**
     * Waits until a torrent has its metadata by looking at the torrent list the app already refreshes, so a torrent that
     * is slow to get metadata costs no requests at all while it waits.
     */
    async function waitForMetadataFromList(hash: string, timeoutMs: number = EXTERNAL_METADATA_TIMEOUT_MS): Promise<boolean> {
      const { useTorrentStore } = await loadTorrentsStoreModule()
      const torrentStore = useTorrentStore()
      const deadline = Date.now() + timeoutMs

      while (Date.now() < deadline) {
        const torrent = torrentStore.getTorrentByHash(hash)
        if (!torrent) return false // removed in the meantime
        if (torrent.hasMetadata) return true
        await new Promise(r => setTimeout(r, METADATA_POLL_MS))
      }
      return false
    }

    /** Applies the file exclusions to a torrent that was added by something else (or by us, without waiting for it) */
    async function processExternalTorrentBlocklist(hash: string): Promise<boolean> {
      const blockedExts = vueTorrentStore.allBlockedExtensions
      if (blockedExts.length === 0) return true
      if (currentlyProcessingExternalHashes.value.has(hash)) return false
      currentlyProcessingExternalHashes.value.add(hash)

      try {
        if (!(await waitForMetadataFromList(hash))) return false

        // Only the part that talks to qBittorrent is limited; waiting for metadata above is free
        return await limitNetwork(async () => {
          const files = await waitForFiles(hash)
          if (files.length === 0) return false

          if (vueTorrentStore.skipPickerForSingleFile && files.length === 1) {
            const blocked = getBlockedFileIds(files, blockedExts)
            if (blocked.length === 1) {
              await qbit.deleteTorrents([hash], true)
              const { default: SingleFileSkippedDialog } = await import('@/components/Dialogs/SingleFileSkippedDialog.vue')
              const dialogStore = useDialogStore()
              useAppLogStore().add('warning', 'exclusions', `Removed single-file torrent because its file is excluded: ${files[0].name}`)
              dialogStore.createDialog(SingleFileSkippedDialog, { filename: files[0].name })
              return true
            }
          }
          await applyExtensionBlocklist(hash, files, blockedExts)
          return true
        })
      } finally {
        currentlyProcessingExternalHashes.value.delete(hash)
      }
    }

    async function cleanupOrphanedTorrents() {
      try {
        const filter = appStore.isFeatureAvailable('5') ? FilterState.STOPPED : FilterState.PAUSED
        const torrents = await qbit.getTorrents({ filter })
        const orphanedHashes = torrents
          .filter(t => t.tags.includes('vt-predownload'))
          .filter(t => !pendingPickerHashes.value.has(t.infohash_v1 || t.hash || ''))
          .filter(t => Date.now() / 1000 - t.added_on > 300) // older than 5 minutes
          .map(t => t.infohash_v1 || t.hash || '')
          .filter(Boolean)

        if (orphanedHashes.length > 0) {
          await qbit.deleteTorrents(orphanedHashes, false)
        }
      } catch {
        // ignore errors during cleanup
      }
    }

    return {
      isFirstInit,
      files,
      urls,
      form,
      addTorrentParams,
      pendingTorrentsCount,
      pushTorrentToQueue,
      initForm,
      resetForm,
      addTorrentStopped,
      waitForMetadata,
      waitForFiles,
      resumeTorrent,
      applyExtensionBlocklist,
      cleanupOrphanedTorrents,
      pendingPickerHashes,
      processedExternalHashes,
      currentlyProcessingExternalHashes,
      processExternalTorrentBlocklist,
      activeLocalAdds,
      deferredExternalHashes,
      isFirstFullSync,
      $reset: () => {
        isFirstInit.value = false
        resetForm()
      },
    }
  },
  {
    persistence: {
      enabled: true,
      storageItems: [
        { storage: sessionStorage, excludePaths: ['files', 'pendingPickerHashes', 'deferredExternalHashes', 'activeLocalAdds', 'isFirstFullSync', 'currentlyProcessingExternalHashes'] },
        { storage: localStorage, includePaths: ['processedExternalHashes'] }
      ],
    },
  }
)

if (import.meta.hot) {
  import.meta.hot.accept(acceptHMRUpdate(useAddTorrentStore, import.meta.hot))
}
