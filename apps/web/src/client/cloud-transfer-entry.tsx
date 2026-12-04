import type { CloudTeam, MethodResult } from '@vis/protocol'
import { useEffect, useRef, useState } from 'react'
import { deriveCloudCapabilities, DESKTOP_HOST } from './cloud-capabilities'
import { CloudDownloadDialog, CloudTransferDialog, type CloudDownloadDialogProps, type TransferRpc } from './ProjectPackage'
import { type SpaceConnection, useSpaceView } from './space'

// W4 §6.3: Desktop moves a local project into a cloud team and downloads a cloud project as a new local one. Both go
// through studiod, which holds the device bearer; the browser-host child never mounts either.

const CLOUD_PROJECT = /^[0-9a-f]{64}$/

/**
 * The teams a local project may move into: every team this account may create projects in, an empty one included.
 * Storage is shown only when the host reports both figures; space already reserved by uploads in flight counts as used.
 */
export function transferTeams(teams: readonly CloudTeam[] | undefined): { id: string; name: string; storage?: { usedBytes: number; limitBytes: number } }[] {
  return (teams ?? []).filter(team => team.writable === true).map(team => {
    const storage = team.storage
    return {
      id: team.id, name: team.name,
      ...(storage && storage.usedBytes !== null && storage.limitBytes !== null ? { storage: { usedBytes: storage.usedBytes + (storage.reservedBytes ?? 0), limitBytes: storage.limitBytes } } : {}),
    }
  })
}

/**
 * The move dialog once the account's teams are known: mounted earlier, an empty list would read as "no teams". A team
 * list that cannot be read closes the attempt with the reason instead. Until the dialog shows, the attempt belongs to
 * the project on screen: switching to another project or a cloud project drops it, so a late team list never opens the
 * old project's dialog. Once shown, the dialog stays through its own trash step, which switches projects by design.
 */
export function CloudTransferEntry({ rpc, spaceId, name, current, onClose, onTeamsFailed, onSourceTrashed, onOpenCloudProject }: {
  rpc: TransferRpc
  spaceId: string
  name: string
  /** Whether spaceId is still the local project on screen, with no cloud project open over it */
  current: boolean
  onClose(): void
  onTeamsFailed(error: unknown): void
  onSourceTrashed(spaceId: string): void
  onOpenCloudProject(projectId: string): void
}) {
  const [teams, setTeams] = useState<ReturnType<typeof transferTeams>>()
  const currentRef = useRef(current)
  currentRef.current = current
  const pendingStale = !teams && !current
  useEffect(() => { if (pendingStale) onClose() }, [pendingStale, onClose])
  useEffect(() => {
    let live = true
    rpc.call<MethodResult<'cloud.listProjects'>>('cloud.listProjects', { includeTeams: true }).then(
      result => { if (live && currentRef.current) setTeams(transferTeams(result.teams)) },
      error => { if (live && currentRef.current) onTeamsFailed(error) },
    )
    return () => { live = false }
  }, [rpc, spaceId])
  return teams ? <CloudTransferDialog rpc={rpc} spaceId={spaceId} name={name} teams={teams} onClose={onClose} onSourceTrashed={onSourceTrashed} onOpenCloudProject={onOpenCloudProject} /> : null
}

/** Whether the open cloud project may be downloaded here: a Desktop editor of a live project with a well-formed id. */
export function useCloudDownloadAllowed(conn: SpaceConnection, projectId: string): boolean {
  const view = useSpaceView(conn)
  return CLOUD_PROJECT.test(projectId) && view.ready && !view.cloudEnded && deriveCloudCapabilities(view.cloudCapabilities, DESKTOP_HOST).packageTransfer
}

export function CloudDownloadButton({ conn, projectId, label, title, onOpen }: { conn: SpaceConnection; projectId: string; label: string; title: string; onOpen(): void }) {
  return useCloudDownloadAllowed(conn, projectId) ? <button className="app-toolbar-button" aria-label={title} title={title} onClick={onOpen}>{label}</button> : null
}

/**
 * The download dialog for as long as this project may be downloaded here. Leaving the project, losing access or a
 * downgrade below editor closes it; a download already running carries on in studiod and resumes when reopened.
 */
export function CloudDownloadEntry({ conn, ...props }: CloudDownloadDialogProps & { conn: SpaceConnection }) {
  const allowed = useCloudDownloadAllowed(conn, props.projectId)
  const { onClose } = props
  useEffect(() => { if (!allowed) onClose() }, [allowed, onClose])
  return allowed ? <CloudDownloadDialog {...props} /> : null
}
