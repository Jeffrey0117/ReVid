import { useEffect, useState } from 'react';
import { useI18n } from '../i18n.jsx';
import { useTheme } from '../theme.jsx';

const getElectronAPI = () => window.electronAPI || null;

// "New version ready — restart to update", bottom-left, once an update has
// finished downloading in the background. Without it the update only landed
// after quitting and reopening twice, with nothing on screen to say so.
// Dismissing hides it until the next launch; the update still installs on quit.
export const UpdateReadyNotice = () => {
    const { t } = useI18n();
    const { theme } = useTheme();
    const [version, setVersion] = useState(null);
    const [dismissed, setDismissed] = useState(false);
    const [restarting, setRestarting] = useState(false);

    useEffect(() => {
        const api = getElectronAPI();
        if (!api?.onUpdateReady) return undefined;
        // It may have finished downloading before this window was listening.
        api.getUpdateStatus?.().then((r) => { if (r?.version) setVersion(r.version); }).catch(() => {});
        return api.onUpdateReady((info) => setVersion(info?.version || '?'));
    }, []);

    if (!version || dismissed) return null;

    const restart = async () => {
        setRestarting(true);
        const r = await getElectronAPI()?.installUpdate?.();
        if (!r?.success) setRestarting(false);
    };

    return (
        <div style={{
            position: 'fixed', left: 16, bottom: 16, zIndex: 400,
            display: 'flex', alignItems: 'center', gap: 10,
            padding: '8px 8px 8px 14px',
            background: theme.dialogBg, border: `1px solid ${theme.border}`,
            borderRadius: 10, boxShadow: '0 8px 30px rgba(0,0,0,0.35)',
            fontSize: 12, color: theme.textSecondary
        }}>
            <span>{t('updateReady')} · v{version}</span>
            <button
                onClick={restart}
                disabled={restarting}
                style={{
                    padding: '5px 12px', borderRadius: 6, border: 'none', cursor: 'pointer',
                    background: theme.accent, color: '#fff', fontSize: 12, fontWeight: 500,
                    opacity: restarting ? 0.6 : 1
                }}
            >
                {t('updateRestart')}
            </button>
            <button
                onClick={() => setDismissed(true)}
                style={{ color: theme.textTertiary, fontSize: 14, padding: '0 4px', background: 'none', border: 'none', cursor: 'pointer' }}
            >
                {'✕'}
            </button>
        </div>
    );
};
