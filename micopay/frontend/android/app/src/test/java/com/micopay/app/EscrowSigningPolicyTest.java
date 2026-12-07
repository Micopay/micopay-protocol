package com.micopay.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

import org.junit.Test;
import org.stellar.sdk.Network;
import org.stellar.sdk.Transaction;
import org.stellar.sdk.xdr.TransactionEnvelope;

import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;

/**
 * Corre los vectores que genera `escrowSigningPolicy.test.ts`: la politica de
 * Java tiene que aceptar y rechazar exactamente lo mismo que la de JS.
 */
public class EscrowSigningPolicyTest {

    private static final class Vector {
        final boolean ok;
        final String reason;
        final String name;
        final String xdr;

        Vector(boolean ok, String reason, String name, String xdr) {
            this.ok = ok;
            this.reason = reason;
            this.name = name;
            this.xdr = xdr;
        }
    }

    private String signer;
    private List<EscrowSigningPolicy.Entry> catalog;
    private final List<Vector> vectors = new ArrayList<>();

    private void load() throws Exception {
        InputStream in = getClass().getResourceAsStream("/escrowSigningVectors.txt");
        if (in == null) throw new IllegalStateException("Faltan los vectores");
        try (BufferedReader reader = new BufferedReader(new InputStreamReader(in, StandardCharsets.UTF_8))) {
            String line;
            while ((line = reader.readLine()) != null) {
                if (line.isEmpty() || line.startsWith("#")) continue;
                String[] parts = line.split("\t");
                if (parts[0].equals("signer")) signer = parts[1];
                else if (parts[0].equals("catalog")) catalog = EscrowSigningPolicy.parseCatalog(parts[1]);
                else vectors.add(new Vector(parts[0].equals("ok"), parts[1], parts[2], parts[3]));
            }
        }
    }

    private static Transaction decode(String xdr) throws Exception {
        return Transaction.fromV1EnvelopeXdr(TransactionEnvelope.fromXdrBase64(xdr).getV1(), Network.TESTNET);
    }

    @Test
    public void coincideConLosVectoresDeJs() throws Exception {
        load();
        assertTrue("Se esperaban vectores", vectors.size() > 20);
        List<String> wrong = new ArrayList<>();
        for (Vector vector : vectors) {
            boolean accepted;
            try {
                EscrowSigningPolicy.validate(decode(vector.xdr), signer, vector.reason, catalog);
                accepted = true;
            } catch (IllegalArgumentException denied) {
                accepted = false;
            }
            if (accepted != vector.ok) wrong.add(vector.name);
        }
        assertEquals("Vectores con resultado distinto al de JS", new ArrayList<String>(), wrong);
    }

    @Test
    public void leeElCatalogo() {
        List<EscrowSigningPolicy.Entry> entries = EscrowSigningPolicy.parseCatalog("CAAA|CSAC|1,CBBB|CSAC|0");
        assertEquals(2, entries.size());
        assertTrue(entries.get(0).create);
        assertFalse(entries.get(1).create);
        assertEquals("CSAC", entries.get(1).sac);
    }

    @Test
    public void rechazaCatalogoMalFormado() {
        assertThrows(IllegalStateException.class, () -> EscrowSigningPolicy.parseCatalog("CAAA,CBBB"));
        assertThrows(IllegalStateException.class, () -> EscrowSigningPolicy.parseCatalog("CAAA|CSAC|si"));
    }

    @Test
    public void conCatalogoVacioNoFirmaNingunEscrow() throws Exception {
        load();
        for (Vector vector : vectors) {
            if (!vector.ok || vector.reason.equals("payment")) continue;
            try {
                EscrowSigningPolicy.validate(decode(vector.xdr), signer, vector.reason,
                    EscrowSigningPolicy.parseCatalog(""));
                fail("Firmó " + vector.name + " sin catálogo");
            } catch (IllegalArgumentException expected) {
                // bien
            }
        }
    }

    @Test
    public void aceptaArgumentosEsperados() {
        EscrowSigningPolicy.requireArgumentCount("lock", 6);
        EscrowSigningPolicy.requireArgumentCount("release", 2);
        EscrowSigningPolicy.requireArgumentCount("decline", 1);
        EscrowSigningPolicy.requireArgumentCount("refund", 1);
        EscrowSigningPolicy.requireArgumentCount("report_paid", 1);
    }

    @Test
    public void rechazaFuncionNoPermitida() {
        assertThrows(IllegalArgumentException.class,
            () -> EscrowSigningPolicy.requireArgumentCount("get_trade", 1));
    }
}
