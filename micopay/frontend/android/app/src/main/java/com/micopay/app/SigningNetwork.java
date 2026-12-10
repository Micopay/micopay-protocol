package com.micopay.app;

import org.stellar.sdk.Network;

import java.util.List;

/**
 * Plan de testnet, fase 3 (§6.0): el APK firma en las dos redes, pero en UNA
 * a la vez. Cada red trae compilado lo suyo: passphrase, escrows aceptados y la
 * llave y dominios del reto SEP-10. Nada de eso viene de la WebView.
 *
 * EL HUECO: con una sola red fija en el build, el plugin comparaba la
 * passphrase con `BuildConfig.STELLAR_NETWORK`. Con selector, si la lista de
 * escrows o la llave SEP-10 fueran las de una red y la passphrase la de otra,
 * el plugin aceptaria firmar contra contratos o servidores que no son de esa
 * red. Por eso todo se elige junto, por nombre de red.
 */
final class SigningNetwork {

    static final String PUBLIC = "PUBLIC";
    static final String TESTNET = "TESTNET";

    final String name;
    final String passphrase;
    final List<EscrowSigningPolicy.Entry> catalog;
    final String sep10SigningKey;
    final String sep10HomeDomain;
    final String sep10WebAuthDomain;

    private SigningNetwork(
        String name,
        List<EscrowSigningPolicy.Entry> catalog,
        String sep10SigningKey,
        String sep10HomeDomain,
        String sep10WebAuthDomain
    ) {
        this.name = name;
        this.passphrase = PUBLIC.equals(name)
            ? Network.PUBLIC.getNetworkPassphrase()
            : Network.TESTNET.getNetworkPassphrase();
        this.catalog = catalog;
        this.sep10SigningKey = sep10SigningKey;
        this.sep10HomeDomain = sep10HomeDomain;
        this.sep10WebAuthDomain = sep10WebAuthDomain;
    }

    /** "PUBLIC" o "TESTNET" (se acepta "MAINNET"); cualquier otra cosa, null. */
    static String parse(String raw) {
        if (raw == null) return null;
        String v = raw.trim().toUpperCase(java.util.Locale.ROOT);
        if (PUBLIC.equals(v) || "MAINNET".equals(v)) return PUBLIC;
        if (TESTNET.equals(v)) return TESTNET;
        return null;
    }

    static SigningNetwork of(
        String name,
        String encodedCatalog,
        String sep10SigningKey,
        String sep10HomeDomain,
        String sep10WebAuthDomain
    ) {
        String parsed = parse(name);
        if (parsed == null) throw new IllegalArgumentException("Red desconocida: " + name);
        return new SigningNetwork(
            parsed,
            EscrowSigningPolicy.parseCatalog(encodedCatalog),
            sep10SigningKey,
            sep10HomeDomain,
            sep10WebAuthDomain
        );
    }

    /** La red guardada si es valida; si no, la del build. */
    static String resolve(String stored, String buildDefault) {
        String parsed = parse(stored);
        if (parsed != null) return parsed;
        String fallback = parse(buildDefault);
        if (fallback == null) throw new IllegalStateException("DEFAULT_NETWORK invalida: " + buildDefault);
        return fallback;
    }
}
