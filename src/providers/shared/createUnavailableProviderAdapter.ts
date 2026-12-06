import type { ProviderCapabilities, ProviderConnection, ProviderId } from "../../domain/models";

const unavailableCapabilities: ProviderCapabilities = {
  canListPlaylists: false,
  canLoadTracks: false,
  canPlay: false,
  canPause: false,
  canSeek: false,
  canControlExternalPlayer: false,
};

export interface UnavailableProviderAdapter {
  readonly providerId: ProviderId;
  readonly limitation: string;
  getConnection(): ProviderConnection;
  connect(): Promise<never>;
}

export function createUnavailableProviderAdapter(
  providerId: ProviderId,
  limitation: string,
): UnavailableProviderAdapter {
  const connection: ProviderConnection = {
    providerId,
    status: "limited",
    accountLabel: "not configured",
    summary: limitation,
    capabilities: unavailableCapabilities,
  };

  return {
    providerId,
    limitation,
    getConnection: () => connection,
    async connect() {
      throw new Error(limitation);
    },
  };
}
