import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import { PasswordInput } from '@aiostreams/ui/password-input';
import type { Option } from '@aiostreams/core';
import { LANGUAGES } from '../../../../../../core/src/utils/constants';
import { Alert } from '@aiostreams/ui/alert';
import { Button } from '@aiostreams/ui/button';
import { Modal } from '@aiostreams/ui/modal';
import { Switch } from '@aiostreams/ui/switch';
import TemplateOption from '../../../shared/template-option';
import {
  cancelTorboxDeviceFlow,
  pollTorboxDeviceFlow,
  startTorboxDeviceFlow,
  updateTorboxSettings,
  validateTorboxToken,
  type TorboxDeviceFlowView,
} from '@/lib/torbox-api';

interface Props {
  open: boolean;
  onOpenChange: (value: boolean) => void;
  values: Record<string, any>;
  /** The instance's TorBox fields, which may fix or prefill the key. */
  credentials: Option[];
  onSubmit: (values: Record<string, any>) => void;
  onClose: () => void;
  children?: ReactNode;
}

const qualityOptions = [
  { label: 'Off (play the native file)', value: 'native' },
  { label: 'Original size', value: 'original' },
  ...['2160p', '1440p', '1080p', '720p', '480p', '360p', '240p', '144p'].map(
    (value) => ({ label: value, value })
  ),
];

const languageOptions = LANGUAGES.map((language) => ({
  label: language,
  value: language,
}));

function bool(value: unknown, fallback = false): boolean {
  if (value === true || value === 'true') return true;
  if (value === false || value === 'false') return false;
  return fallback;
}

function mmss(milliseconds: number): string {
  const seconds = Math.max(0, Math.ceil(milliseconds / 1000));
  return `${Math.floor(seconds / 60)
    .toString()
    .padStart(2, '0')}:${(seconds % 60).toString().padStart(2, '0')}`;
}

export function TorboxServiceModal({
  open,
  onOpenChange,
  values,
  credentials,
  onSubmit,
  onClose,
  children,
}: Props) {
  const [localValues, setLocalValues] = useState<Record<string, any>>({});
  const [flow, setFlow] = useState<TorboxDeviceFlowView | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now());
  const [typedKey, setTypedKey] = useState('');

  useEffect(() => {
    if (!open) return;
    const fixed = credentials.find((option) => option.id === 'apiKey');
    const fixedKey = fixed?.forced || fixed?.default;
    setLocalValues({
      audioLanguage: 'auto',
      subtitleLanguage: 'off',
      ...(fixedKey ? { apiKey: fixedKey } : {}),
      ...values,
      playbackQuality: values.playbackQuality || 'native',
    });
    setTypedKey('');
    setFlow(null);
    setError(null);
  }, [open, values, credentials]);

  useEffect(() => {
    if (!open) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [open]);

  useEffect(() => {
    if (
      !open ||
      flow?.status !== 'waiting' ||
      !flow.flowSecret ||
      Date.now() >= flow.expiresAt
    ) {
      return;
    }
    const timer = window.setInterval(async () => {
      try {
        const next = await pollTorboxDeviceFlow(flow.flowId, flow.flowSecret!);
        setFlow((current) => ({
          ...next,
          flowSecret: current?.flowSecret,
        }));
        if (next.status === 'connected' && next.token) {
          const settings = next.settings ?? {};
          setLocalValues((current) => ({
            ...current,
            apiKey: next.token,
            credentialSource: 'device_code',
            torrentCacheAndPlay: String(
              settings.stremio_wait_for_download_torrent ?? false
            ),
            usenetCacheAndPlay: String(
              settings.stremio_wait_for_download_usenet ?? false
            ),
            appendFilename: String(settings.append_filename_to_links ?? false),
          }));
        } else if (next.status !== 'waiting') {
          setError(
            next.error || 'TorBox authorization expired or was cancelled'
          );
          setFlow(null);
        }
      } catch (cause) {
        const message =
          cause instanceof Error ? cause.message : 'Connection failed';
        setError(message);
        // The server forgot the code, so asking again cannot succeed.
        if (/flow not found/i.test(message)) setFlow(null);
      }
    }, 2000);
    return () => window.clearInterval(timer);
  }, [open, flow?.flowId, flow?.flowSecret, flow?.status, flow?.expiresAt]);

  const connected =
    typeof localValues.apiKey === 'string' && localValues.apiKey;
  const expiresIn = useMemo(
    () => (flow ? mmss(flow.expiresAt - now) : '00:00'),
    [flow, now]
  );

  const connect = async () => {
    setBusy(true);
    setError(null);
    try {
      setFlow(await startTorboxDeviceFlow());
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Connection failed');
    } finally {
      setBusy(false);
    }
  };

  const useTypedKey = async () => {
    const apiKey = typedKey.trim();
    if (!apiKey) return;
    setBusy(true);
    setError(null);
    try {
      const { settings } = await validateTorboxToken(apiKey);
      setLocalValues((current) => ({
        ...current,
        apiKey,
        credentialSource: 'legacy',
        torrentCacheAndPlay: String(
          settings.stremio_wait_for_download_torrent ?? false
        ),
        usenetCacheAndPlay: String(
          settings.stremio_wait_for_download_usenet ?? false
        ),
        appendFilename: String(settings.append_filename_to_links ?? false),
      }));
      setTypedKey('');
      setFlow(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'TorBox rejected it');
    } finally {
      setBusy(false);
    }
  };

  const refreshSettings = async () => {
    if (!localValues.apiKey) return;
    setBusy(true);
    try {
      const result = await validateTorboxToken(localValues.apiKey);
      setLocalValues((current) => ({
        ...current,
        torrentCacheAndPlay: String(
          result.settings.stremio_wait_for_download_torrent ?? false
        ),
        usenetCacheAndPlay: String(
          result.settings.stremio_wait_for_download_usenet ?? false
        ),
        appendFilename: String(
          result.settings.append_filename_to_links ?? false
        ),
      }));
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Validation failed');
    } finally {
      setBusy(false);
    }
  };

  const setRemoteToggle = async (
    field: 'torrentCacheAndPlay' | 'usenetCacheAndPlay',
    apiField:
      'stremio_wait_for_download_torrent' | 'stremio_wait_for_download_usenet',
    value: boolean
  ) => {
    if (!localValues.apiKey) return;
    const previous = localValues[field];
    setLocalValues((current) => ({ ...current, [field]: String(value) }));
    try {
      await updateTorboxSettings(localValues.apiKey, { [apiField]: value });
    } catch (cause) {
      setLocalValues((current) => ({ ...current, [field]: previous }));
      setError(cause instanceof Error ? cause.message : 'Update failed');
    }
  };

  const cancelFlow = async () => {
    if (flow?.flowSecret) {
      await cancelTorboxDeviceFlow(flow.flowId, flow.flowSecret).catch(
        () => {}
      );
    }
    setFlow(null);
  };

  return (
    <Modal open={open} onOpenChange={onOpenChange} title="Configure TorBox">
      <form
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          if (connected && flow?.status !== 'waiting') onSubmit(localValues);
        }}
      >
        {error && <Alert intent="alert">{error}</Alert>}

        {!connected && !flow && (
          <div className="space-y-4">
            <div className="space-y-2 text-center">
              <p className="text-sm text-[--muted]">Status: Not Connected</p>
              <Button
                type="button"
                className="w-full"
                onClick={connect}
                loading={busy}
              >
                Sign in with QR code
              </Button>
            </div>
            <p className="text-center text-xs text-[--muted]">or</p>
            <div className="space-y-2">
              <PasswordInput
                label="API key"
                value={typedKey}
                onValueChange={setTypedKey}
                help="From torbox.app/settings"
              />
              <Button
                type="button"
                className="w-full"
                intent="primary-outline"
                disabled={!typedKey.trim()}
                loading={busy}
                onClick={useTypedKey}
              >
                Use API key
              </Button>
            </div>
          </div>
        )}

        {flow && flow.status === 'waiting' && (
          <div className="space-y-3 text-center">
            <p className="text-sm text-[--muted]">
              Scan with your phone, or open TorBox and enter the code:
            </p>
            <div className="mx-auto w-fit rounded-md bg-white p-3">
              <QRCodeSVG value={flow.verificationUrl} size={176} />
            </div>
            <div className="text-4xl font-mono font-bold tracking-[0.25em]">
              {flow.userCode}
            </div>
            <Button
              type="button"
              onClick={() =>
                window.open(
                  flow.verificationUrl,
                  '_blank',
                  'noopener,noreferrer'
                )
              }
            >
              Open TorBox
            </Button>
            <p className="text-xs break-all text-[--muted]">
              {flow.friendlyVerificationUrl || flow.verificationUrl}
            </p>
            <p className="text-sm">Waiting for authorization…</p>
            <p className="text-xs text-[--muted]">Expires in {expiresIn}</p>
            <Button type="button" intent="primary-outline" onClick={cancelFlow}>
              Cancel
            </Button>
          </div>
        )}

        {connected && flow?.status !== 'waiting' && (
          <>
            <Alert intent="success">✓ TorBox Connected</Alert>
            <div className="space-y-3 rounded-[--radius-md] border p-3">
              <div className="flex items-center justify-between gap-3">
                <span className="text-sm">Torrent Cache &amp; Play</span>
                <Switch
                  value={bool(localValues.torrentCacheAndPlay)}
                  onValueChange={(value) =>
                    setRemoteToggle(
                      'torrentCacheAndPlay',
                      'stremio_wait_for_download_torrent',
                      value
                    )
                  }
                />
              </div>
              <div className="flex items-center justify-between gap-3">
                <span className="text-sm">Usenet Cache &amp; Play</span>
                <Switch
                  value={bool(localValues.usenetCacheAndPlay)}
                  onValueChange={(value) =>
                    setRemoteToggle(
                      'usenetCacheAndPlay',
                      'stremio_wait_for_download_usenet',
                      value
                    )
                  }
                />
              </div>
              <div className="flex items-center justify-between gap-3">
                <span className="text-sm">Append Filename to Native Links</span>
                <Switch
                  value={bool(localValues.appendFilename)}
                  onValueChange={(value) =>
                    setLocalValues((current) => ({
                      ...current,
                      appendFilename: String(value),
                    }))
                  }
                />
              </div>
            </div>

            <TemplateOption
              option={{
                id: 'playbackQuality',
                name: 'TorBox transcoding',
                description:
                  'Off plays the file as is. Any other choice plays each TorBox source through TorBox’s transcoder (TorBox Pro), never larger than the file.',
                type: 'select',
                required: false,
                options: qualityOptions,
              }}
              value={localValues.playbackQuality}
              onChange={(value) =>
                setLocalValues((current) => ({
                  ...current,
                  playbackQuality: value,
                }))
              }
            />
            <TemplateOption
              option={{
                id: 'audioLanguage',
                name: 'Preferred Audio',
                description:
                  'Used when transcoding. A file without it plays its default track.',
                type: 'select',
                required: false,
                options: [{ label: 'Auto', value: 'auto' }, ...languageOptions],
              }}
              value={localValues.audioLanguage}
              onChange={(value) =>
                setLocalValues((current) => ({
                  ...current,
                  audioLanguage: value,
                }))
              }
            />
            <TemplateOption
              option={{
                id: 'subtitleLanguage',
                name: 'Preferred Subtitles',
                description:
                  'Used when transcoding. Skipped if the file has none in this language.',
                type: 'select',
                required: false,
                options: [
                  { label: 'Off', value: 'off' },
                  { label: 'Auto', value: 'auto' },
                  ...languageOptions,
                ],
              }}
              value={localValues.subtitleLanguage}
              onChange={(value) =>
                setLocalValues((current) => ({
                  ...current,
                  subtitleLanguage: value,
                }))
              }
            />
          </>
        )}

        {children}

        <div className="flex gap-2">
          <Button
            type="button"
            className="w-full"
            intent="primary-outline"
            onClick={onClose}
          >
            Close
          </Button>
          <Button
            type="submit"
            className="w-full"
            disabled={!connected || flow?.status === 'waiting'}
          >
            Save
          </Button>
        </div>
      </form>
    </Modal>
  );
}
