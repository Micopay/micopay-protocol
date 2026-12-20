package com.micopay.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotEquals;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertThrows;

import org.junit.Test;
import org.stellar.sdk.Network;

/**
 * Fase 3 de testnet: el APK firma en las dos redes, una a la vez. Fija que la
 * passphrase, los escrows y la llave SEP-10 salen juntos de la misma red, y
 * que una red guardada desconocida no se adivina.
 */
public class SigningNetworkTest {

    private static final String MAIN_ESCROW =
        "CCM4E3DA6QKAQOJYHH5UQ3AFXIUVYDDTBWTPLKAHYJK6ASATVVZZP3KO|CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA|1";
    private static final String TEST_ESCROW =
        "CCX5E4ALJ5J5ZUOW7ZKXYDJ23ZREKDWYR6JR62NBOSTHUQ3LIGKG6GU4|CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC|1";

    @Test
    public void cadaRedTraeSuPassphraseYSusEscrows() {
        SigningNetwork main = SigningNetwork.of("PUBLIC", MAIN_ESCROW, "GMAIN", "app.micopay.com.mx", "api.micopay.app");
        SigningNetwork test = SigningNetwork.of("TESTNET", TEST_ESCROW, "GTEST", "app.micopay.com.mx", "api-testnet.micopay.app");

        assertEquals(Network.PUBLIC.getNetworkPassphrase(), main.passphrase);
        assertEquals(Network.TESTNET.getNetworkPassphrase(), test.passphrase);
        assertEquals("CCM4E3DA6QKAQOJYHH5UQ3AFXIUVYDDTBWTPLKAHYJK6ASATVVZZP3KO", main.catalog.get(0).contract);
        assertEquals("CCX5E4ALJ5J5ZUOW7ZKXYDJ23ZREKDWYR6JR62NBOSTHUQ3LIGKG6GU4", test.catalog.get(0).contract);
        assertNotEquals(main.sep10WebAuthDomain, test.sep10WebAuthDomain);
        assertEquals("GTEST", test.sep10SigningKey);
    }

    @Test
    public void laRedGuardadaMandaYUnaDesconocidaCaeALaDelBuild() {
        assertEquals("TESTNET", SigningNetwork.resolve("TESTNET", "PUBLIC"));
        assertEquals("PUBLIC", SigningNetwork.resolve("mainnet", "TESTNET"));
        assertEquals("PUBLIC", SigningNetwork.resolve(null, "PUBLIC"));
        assertEquals("TESTNET", SigningNetwork.resolve("FUTURENET", "TESTNET"));
        assertNull(SigningNetwork.parse("FUTURENET"));
    }

    @Test
    public void unaRedDesconocidaNoSeConstruye() {
        assertThrows(IllegalArgumentException.class,
            () -> SigningNetwork.of("FUTURENET", TEST_ESCROW, "G", "a", "b"));
        assertThrows(IllegalStateException.class, () -> SigningNetwork.resolve(null, "OTRA"));
    }
}
