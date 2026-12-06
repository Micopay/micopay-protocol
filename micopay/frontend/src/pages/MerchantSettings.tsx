import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getMerchantConfig, updateMerchantConfigWithOfflineSupport, updateMerchantLocation, getCurrentUser, setAvailability, MerchantConfig } from '../services/api';
import { resolveErrorMessage } from '../constants/errorMap';
import { useOfflineQueue } from '../hooks/useOfflineQueue';
import { useGeolocation } from '../hooks/useGeolocation';
import MapReal from '../components/MapReal';
import i18n from '../i18n';

// Textos que no pasan por el hook: el arbol se vuelve a pintar al cambiar de idioma.
const tr = (key: string, options?: Record<string, unknown>) => i18n.t(key, options);

interface MerchantSettingsProps {
  token: string | null;
  onBack: () => void;
  /**
   * Llegar desde el atajo de la bandeja: baja hasta la ubicación, la abre para
   * editar y pide el GPS de una vez.
   */
  focusLocation?: boolean;
}

interface LocationState {
  latitude: number | null;
  longitude: number | null;
  area_label: string | null;
  meeting_point: string | null;
  publish_storefront: boolean;
}

function editableConfig(config: MerchantConfig) {
  return {
    rate_percent: config.rate_percent,
    min_trade_mxn: config.min_trade_mxn,
    max_trade_mxn: config.max_trade_mxn,
    daily_cap_mxn: config.daily_cap_mxn,
  };
}

export default function MerchantSettings({
  token,
  onBack,
  focusLocation = false,
}: MerchantSettingsProps) {
  const { t } = useTranslation();
  const [form, setForm] = useState({
    rate_percent: 1,
    min_trade_mxn: 100,
    max_trade_mxn: 50000,
    daily_cap_mxn: 250000,
  });
  const [availability, setAvailabilityState] = useState<
    "online" | "offline" | "paused"
  >("online");
  const [maxProviderFeePercent, setMaxProviderFeePercent] = useState(5.2);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [messageType, setMessageType] = useState<'success' | 'error' | 'warning' | null>(null);
  const offlineQueue = useOfflineQueue(token);

  // Location (WP2): loaded from the same GET /merchants/me/config call, kept separate
  // from `form` because PUT /merchants/me/config rejects unknown properties.
  const [location, setLocation] = useState<LocationState>({ latitude: null, longitude: null, area_label: null, meeting_point: null, publish_storefront: false });
  const [editingLocation, setEditingLocation] = useState(false);
  const [pickerPosition, setPickerPosition] = useState<{ lat: number; lng: number } | null>(null);
  const [addressText, setAddressText] = useState('');
  // RED-3: consentimiento explicito para publicar el punto exacto. Por
  // omision false: escribirlo no equivale a autorizar su publicacion.
  const [publishStorefront, setPublishStorefront] = useState(false);
  const [savingLocation, setSavingLocation] = useState(false);
  const geo = useGeolocation(false);
  // El agente pidió su ubicación actual: cuando llegue, el pin salta ahí.
  // Con una bandera y no con el cambio de coordenadas, porque pedirla dos
  // veces en el mismo lugar no cambia lat/lng y el pin arrastrado no volvería.
  const [awaitingGps, setAwaitingGps] = useState(false);
  const [gpsDenied, setGpsDenied] = useState(false);
  const locationRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!token) {
      setLoading(false);
      return;
    }

    const load = async () => {
      try {
        const [config, user] = await Promise.all([
          getMerchantConfig(token),
          getCurrentUser(token),
        ]);
        setForm(editableConfig(config));
        setMaxProviderFeePercent(config.max_provider_fee_percent ?? 5.2);
        setLocation({
          latitude: config.latitude ?? null,
          longitude: config.longitude ?? null,
          area_label: config.area_label ?? null,
          meeting_point: config.meeting_point ?? null,
          publish_storefront: config.publish_storefront ?? false,
        });
        setAddressText(config.meeting_point ?? '');
        setPublishStorefront(config.publish_storefront ?? false);
        // KYC-1: era `(user as any).verification_status`. El cast tapaba que
        // el campo no existe; el estado real es `availability`.
        const status = user.availability;
        // Y comparaba contra "verified", un valor que ese campo nunca tuvo.
        setAvailabilityState(
          status === "online"
            ? "online"
            : status === "paused"
              ? "paused"
              : "offline",
        );
      } catch (err: any) {
        setMessage(resolveErrorMessage(err).message);
      } finally {
        setLoading(false);
      }
    };
    load();
  }, [token]);

  useEffect(() => {
    if (!awaitingGps || geo.loading) return;
    if (geo.lat != null && geo.lng != null) {
      setPickerPosition({ lat: geo.lat, lng: geo.lng });
    }
    setAwaitingGps(false);
  }, [awaitingGps, geo.loading, geo.lat, geo.lng]);

  const fetchCurrentLocation = async () => {
    setGpsDenied(false);
    setAwaitingGps(true);
    const perm = await geo.requestPermission();
    if (perm === 'denied' || perm === 'permanently_denied') {
      setAwaitingGps(false);
      setGpsDenied(true);
    }
  };

  const startLocationEdit = () => {
    setEditingLocation(true);
    if (location.latitude != null && location.longitude != null) {
      setPickerPosition({ lat: location.latitude, lng: location.longitude });
    }
  };

  const cancelLocationEdit = () => {
    setEditingLocation(false);
    setAwaitingGps(false);
    setPickerPosition(
      location.latitude != null && location.longitude != null
        ? { lat: location.latitude, lng: location.longitude }
        : null,
    );
    setAddressText(location.meeting_point ?? '');
    setPublishStorefront(location.publish_storefront);
  };

  // Atajo de la bandeja: una vez cargado, bajar a la ubicación, abrirla y
  // pedir el GPS.
  const focusedRef = useRef(false);
  useEffect(() => {
    if (!focusLocation || loading || focusedRef.current) return;
    focusedRef.current = true;
    locationRef.current?.scrollIntoView?.({ behavior: 'smooth' });
    startLocationEdit();
    void fetchCurrentLocation();
  }, [focusLocation, loading]); // eslint-disable-line react-hooks/exhaustive-deps

  const saveLocation = async () => {
    if (!token || !pickerPosition) return;
    setSavingLocation(true);
    setMessage(null);
    setMessageType(null);
    try {
      const result = await updateMerchantLocation(
        {
          latitude: pickerPosition.lat,
          longitude: pickerPosition.lng,
          // RED-3: lo que el proveedor escribe aqui es el PUNTO DE
          // ENCUENTRO, privado por omision. Publicarlo es una decision
          // aparte y explicita; no se infiere de que este lleno. Vacío lo
          // borra: el agente lo dejó así en el formulario.
          meeting_point: addressText.trim(),
          publish_storefront: publishStorefront,
        },
        token,
      );
      setLocation({
        latitude: result.latitude,
        longitude: result.longitude,
        area_label: result.area_label,
        meeting_point: result.meeting_point,
        publish_storefront: result.publish_storefront,
      });
      setEditingLocation(false);
      setMessage(t('merchantSettings.location.saveSuccess'));
      setMessageType('success');
    } catch (err: any) {
      setMessage(resolveErrorMessage(err).message);
      setMessageType('error');
    } finally {
      setSavingLocation(false);
    }
  };

  const togglePause = async () => {
    if (!token) return;
    const next = availability === "paused" ? "online" : "paused";
    setSaving(true);
    try {
      await setAvailability(next, token);
      setAvailabilityState(next);
      setMessage(
        next === "paused" ? tr('merchantSettingsText.paused') : tr('merchantSettingsText.resumed'),
      );
    } catch (err: any) {
      setMessage(tr('merchantSettingsText.s1'));
    } finally {
      setSaving(false);
    }
  };

  const save = async () => {
    if (!token) return;
    if (![form.rate_percent, form.min_trade_mxn, form.max_trade_mxn, form.daily_cap_mxn].every(Number.isFinite)) {
      setMessage(tr('merchantSettingsText.s2'));
      setMessageType('error');
      return;
    }
    setSaving(true);
    setMessage(null);
    setMessageType(null);
    try {
      const result = await updateMerchantConfigWithOfflineSupport(
        token,
        form,
        offlineQueue.queueMutationAsync,
      );
      
      setForm(editableConfig(result.config));
      setMaxProviderFeePercent(
        result.config.max_provider_fee_percent ?? maxProviderFeePercent,
      );
      
      if (result.queued) {
        setMessage(tr('merchantSettingsText.s3'));
        setMessageType('warning');
      } else {
        setMessage(tr('merchantSettingsText.s4'));
        setMessageType('success');
      }
    } catch (err: any) {
      // #13: un 400 de validacion caia en "La operacion no pudo terminarse." y
      // ocultaba la causa (p. ej. tasa fuera de rango). Si el servidor dice
      // por que, eso es lo que se muestra.
      const serverMessage = err?.response?.data?.message;
      setMessage(typeof serverMessage === 'string' && serverMessage
        ? serverMessage
        : resolveErrorMessage(err).message);
      setMessageType('error');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="bg-surface text-on-surface min-h-screen px-6 pt-10 pb-32 max-w-xl mx-auto">
      <button className="mb-6 text-sm font-semibold text-verde" onClick={onBack}>{tr('merchantSettingsText.s5')}</button>
      <h1 className="text-2xl font-bold mb-2">{tr('merchantSettingsText.s6')}</h1>
      <p className="text-sm text-on-surface-variant mb-8">{tr('merchantSettingsText.s7')}</p>

      {loading ? (
        <p>{tr('merchantSettingsText.loading')}</p>
      ) : (
        <div className="space-y-5">
          <section className="bg-papel rounded-sm p-5 border border-slate-100 mb-8">
            <div className="flex items-center justify-between gap-4">
              <div>
                <p className="font-bold text-on-surface">{tr('merchantSettingsText.s8')}
                </p>
                <p className="text-xs text-on-surface-variant">
                  {availability === "paused"
                    ? tr('merchantSettingsText.s9')
                    : tr('merchantSettingsText.s10')}
                </p>
              </div>
              <button
                onClick={togglePause}
                disabled={saving}
                className={`px-6 py-2 rounded-full font-bold text-xs transition-all ${
                  availability === "paused"
                    ? "bg-emerald-500 text-papel shadow-emerald-500/20"
                    : "bg-error text-papel shadow-error/20"
                }`}
              >
                {availability === "paused" ? tr('merchantSettings.resume') : tr('merchantSettings.pause')}
              </button>
            </div>
          </section>

          <Field
            label={tr('merchantSettingsText.agentFee', { max: maxProviderFeePercent })}
            value={form.rate_percent}
            step="0.1"
            min={0}
            max={maxProviderFeePercent}
            onChange={(v) =>
              setForm((f) => ({ ...f, rate_percent: toFieldNumber(v) }))
            }
          />
          <Field
            label={tr('merchantSettingsText.s11')}
            value={form.min_trade_mxn}
            onChange={(v) =>
              setForm((f) => ({ ...f, min_trade_mxn: toFieldNumber(v) }))
            }
          />
          <Field
            label={tr('merchantSettingsText.s12')}
            value={form.max_trade_mxn}
            onChange={(v) =>
              setForm((f) => ({ ...f, max_trade_mxn: toFieldNumber(v) }))
            }
          />
          <Field
            label={tr('merchantSettingsText.dailyCap')}
            value={form.daily_cap_mxn}
            onChange={(v) =>
              setForm((f) => ({ ...f, daily_cap_mxn: toFieldNumber(v) }))
            }
          />

          <section ref={locationRef} className="bg-papel rounded-sm p-5 border border-slate-100 mb-8 scroll-mt-28">
            <p className="font-bold text-on-surface mb-1">{t('merchantSettings.location.title')}</p>

            {!editingLocation && location.latitude != null && location.longitude != null ? (
              <div className="space-y-3">
                <MapReal
                  pickerMode
                  pickerPosition={{ lat: location.latitude, lng: location.longitude }}
                  userPosition={{ lat: location.latitude, lng: location.longitude }}
                />
                {location.meeting_point && (
                  <p className="text-sm text-on-surface-variant">{location.meeting_point}</p>
                )}
                <button
                  type="button"
                  className="w-full rounded-sm border border-primary text-verde font-semibold py-2.5"
                  onClick={startLocationEdit}
                >
                  {t('merchantSettings.location.change')}
                </button>
              </div>
            ) : (
              <div className="space-y-3">
                {!pickerPosition && (
                  <p className="text-xs text-on-surface-variant">{t('merchantSettings.location.notSet')}</p>
                )}

                {/* Siempre a la mano: el agente que se movió no tiene que
                    arrastrar el pin desde donde estaba. */}
                <button
                  type="button"
                  className={`w-full rounded-sm font-semibold py-2.5 disabled:opacity-60 flex items-center justify-center gap-2 ${
                    pickerPosition ? 'border border-primary text-verde' : 'bg-verde text-papel'
                  }`}
                  disabled={geo.loading || awaitingGps}
                  onClick={() => { void fetchCurrentLocation(); }}
                >
                  <span aria-hidden="true" className="material-symbols-outlined text-base">near_me</span>
                  {geo.loading || awaitingGps ? t('merchantSettings.location.gettingLocation') : t('merchantSettings.location.useCurrent')}
                </button>
                {gpsDenied ? (
                  <div className="rounded-sm border border-amber-200 bg-amber-50 p-3">
                    <p className="text-xs text-amber-900">{t('merchantSettings.location.permissionDenied')}</p>
                    <button
                      type="button"
                      className="mt-2 text-xs font-bold text-verde underline min-h-10"
                      onClick={() => geo.openSettings()}
                    >
                      {t('merchantSettings.location.openSettings')}
                    </button>
                  </div>
                ) : geo.error && !awaitingGps ? (
                  <p className="text-xs text-error">{t('merchantSettings.location.locationError')}</p>
                ) : null}

                {pickerPosition && (
                  <div className="space-y-3">
                    <MapReal
                      pickerMode
                      pickerPosition={pickerPosition}
                      userPosition={pickerPosition}
                      onPickerPositionChange={setPickerPosition}
                    />
                    <p className="text-xs text-on-surface-variant">{t('merchantSettings.location.dragHint')}</p>

                    <label className="block">
                      <span className="block text-sm font-medium mb-2">{t('merchantSettings.location.addressLabel')}</span>
                      <input
                        type="text"
                        maxLength={200}
                        value={addressText}
                        placeholder={t('merchantSettings.location.addressPlaceholder')}
                        onChange={(e) => setAddressText(e.target.value)}
                        className="w-full rounded-sm border border-slate-200 px-4 py-3"
                      />
                      {/* RED-3: decir con claridad qué es público y qué no.
                          El criterio del issue pide exactamente esto. */}
                      <p className="mt-2 text-xs text-gris leading-relaxed">{tr('merchantSettingsText.s13')}{' '}<strong>{tr('merchantSettingsText.s14')}</strong>{tr('merchantSettingsText.s15')}
                      </p>
                    </label>

                    {/* RED-3: consentimiento explícito. Escribir la dirección
                        no equivale a autorizar su publicación. */}
                    <label className="flex items-start gap-3 rounded-sm border-2 border-tinta bg-fondo p-3">
                      <input
                        type="checkbox"
                        checked={publishStorefront}
                        onChange={(e) => setPublishStorefront(e.target.checked)}
                        className="mt-0.5 h-5 w-5 flex-shrink-0"
                      />
                      <span className="text-xs text-tinta leading-relaxed">
                        <strong>{tr('merchantSettingsText.s16')}</strong>{tr('merchantSettingsText.s17')}
                      </span>
                    </label>

                    <div className="flex gap-3">
                      {editingLocation && (
                        <button
                          type="button"
                          className="flex-1 rounded-sm border border-slate-200 text-on-surface-variant font-semibold py-2.5"
                          onClick={cancelLocationEdit}
                        >
                          {t('merchantSettings.location.cancel')}
                        </button>
                      )}
                      <button
                        type="button"
                        className="flex-1 rounded-sm bg-verde text-papel font-semibold py-2.5 disabled:opacity-60"
                        disabled={savingLocation}
                        onClick={saveLocation}
                      >
                        {savingLocation ? t('merchantSettings.location.saving') : t('merchantSettings.location.save')}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}
          </section>

          <button
            className="w-full rounded-sm bg-verde text-papel font-semibold py-3 disabled:opacity-60"
            disabled={saving || !token || offlineQueue.isSyncing}
            onClick={save}
          >
            {saving ? tr('merchantSettingsText.saving') : offlineQueue.isSyncing ? tr('merchantSettingsText.syncing') : tr('merchantSettingsText.saveChanges')}
          </button>

          {message && (
            <p className={`text-sm font-medium p-3 rounded ${
              messageType === 'success' ? 'bg-green-50 text-green-800 border border-green-200' :
              messageType === 'error' ? 'bg-red-50 text-red-800 border border-red-200' :
              'bg-amber-50 text-amber-800 border border-amber-200'
            }`}>
              {message}
            </p>
          )}
        </div>
      )}
    </div>
  );
}

/** #13: un campo vacio queda vacio (NaN), no se vuelve 0 con el cursor detras. */
function toFieldNumber(v: string): number {
  return v.trim() === '' ? NaN : Number(v);
}

function Field({
  label,
  value,
  onChange,
  step = "1",
  min,
  max,
}: {
  label: string;
  value: number;
  onChange: (v: string) => void;
  step?: string;
  min?: number;
  max?: number;
}) {
  return (
    <label className="block">
      <span className="block text-sm font-medium mb-2">{label}</span>
      <input
        type="number"
        inputMode="decimal"
        step={step}
        min={min}
        max={max}
        value={Number.isFinite(value) ? value : ''}
        onChange={(e) => onChange(e.target.value)}
        className="w-full rounded-sm border border-slate-200 px-4 py-3"
      />
    </label>
  );
}
