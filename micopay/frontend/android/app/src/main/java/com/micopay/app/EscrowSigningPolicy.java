package com.micopay.app;

import org.stellar.sdk.Address;
import org.stellar.sdk.Transaction;
import org.stellar.sdk.operations.ChangeTrustOperation;
import org.stellar.sdk.operations.InvokeHostFunctionOperation;
import org.stellar.sdk.operations.Operation;
import org.stellar.sdk.operations.PaymentOperation;
import org.stellar.sdk.scval.Scv;
import org.stellar.sdk.xdr.HostFunctionType;
import org.stellar.sdk.xdr.InvokeContractArgs;
import org.stellar.sdk.xdr.SCVal;
import org.stellar.sdk.xdr.SorobanAuthorizationEntry;
import org.stellar.sdk.xdr.SorobanAuthorizedFunctionType;
import org.stellar.sdk.xdr.SorobanAuthorizedInvocation;
import org.stellar.sdk.xdr.SorobanCredentials;
import org.stellar.sdk.xdr.SorobanCredentialsType;

import java.io.IOException;
import java.math.BigInteger;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;

/**
 * Reglas nativas de lo que se puede firmar contra el escrow. Viven aqui, y no en
 * JavaScript, para que sigan vigentes aunque la capa web quede comprometida.
 *
 * Es la misma regla que `escrowSigningPolicy.ts`, y las dos se prueban con los
 * mismos vectores (`escrowSigningVectors.txt`). El catalogo sale de
 * `frontend/escrow-contracts.json` y Gradle lo fija en el build.
 */
final class EscrowSigningPolicy {

    private EscrowSigningPolicy() {}

    /** Una fila del catalogo: el contrato, el SAC de su activo y si crea operaciones. */
    static final class Entry {
        final String contract;
        final String sac;
        final boolean create;

        Entry(String contract, String sac, boolean create) {
            this.contract = contract;
            this.sac = sac;
            this.create = create;
        }
    }

    /** Formato de `BuildConfig.ESCROW_CATALOG_<RED>`: `CONTRATO|SAC|1` separados por coma. */
    static List<Entry> parseCatalog(String encoded) {
        List<Entry> entries = new ArrayList<>();
        if (encoded == null || encoded.isEmpty()) return entries;
        for (String row : encoded.split(",")) {
            String[] parts = row.split("\\|");
            if (parts.length != 3 || !(parts[2].equals("1") || parts[2].equals("0"))) {
                throw new IllegalStateException("Catalogo de escrows mal formado");
            }
            entries.add(new Entry(parts[0], parts[1], parts[2].equals("1")));
        }
        return Collections.unmodifiableList(entries);
    }

    static void requireArgumentCount(String function, int count) {
        int expected;
        switch (function) {
            case "lock":
                expected = 6;
                break;
            case "release":
                expected = 2;
                break;
            case "decline":
            case "refund":
            case "report_paid":
                expected = 1;
                break;
            default:
                throw new IllegalArgumentException("Función de escrow no permitida");
        }
        if (count != expected) {
            throw new IllegalArgumentException("Los argumentos no coinciden con la función del escrow");
        }
    }

    private static boolean isEscrowReason(String reason) {
        return "lock".equals(reason) || "release".equals(reason) || "decline".equals(reason)
            || "refund".equals(reason) || "report_paid".equals(reason);
    }

    /**
     * Revisa la intencion completa de una transaccion ya decodificada. Quien
     * llama ya comprobo la red, que no sea fee-bump, que no traiga firmas y que
     * la fuente sea la llave protegida.
     */
    static void validate(Transaction transaction, String account, String reason, List<Entry> catalog) {
        Operation[] operations = transaction.getOperations();
        if (operations.length != 1) {
            throw new IllegalArgumentException("La intención debe contener exactamente una operación");
        }
        Operation operation = operations[0];
        if ("payment".equals(reason)) {
            if (!(operation instanceof PaymentOperation) && !(operation instanceof ChangeTrustOperation)) {
                throw new IllegalArgumentException("La intención de pago contiene una operación no permitida");
            }
            return;
        }
        if (!isEscrowReason(reason)) {
            throw new IllegalArgumentException("Esta intención todavía no está habilitada en el firmador nativo");
        }
        if (!(operation instanceof InvokeHostFunctionOperation)) {
            throw new IllegalArgumentException("La intención de escrow no invoca un contrato");
        }
        validateInvocation((InvokeHostFunctionOperation) operation, account, reason, catalog);
    }

    private static void validateInvocation(
        InvokeHostFunctionOperation operation,
        String account,
        String reason,
        List<Entry> catalog
    ) {
        if (operation.getSourceAccount() != null && !account.equals(operation.getSourceAccount())) {
            throw new IllegalArgumentException("La operación es de otra cuenta");
        }
        if (operation.getHostFunction().getDiscriminant() != HostFunctionType.HOST_FUNCTION_TYPE_INVOKE_CONTRACT) {
            throw new IllegalArgumentException("La intención no es una llamada de contrato");
        }
        InvokeContractArgs call = operation.getHostFunction().getInvokeContract();
        String contractId = Address.fromSCAddress(call.getContractAddress()).toString();
        Entry entry = null;
        for (Entry candidate : catalog) {
            if (candidate.contract.equals(contractId)) entry = candidate;
        }
        if (entry == null) throw new IllegalArgumentException("El contrato no es un escrow de MicoPay");

        String function = symbol(call);
        if (!reason.equals(function)) {
            throw new IllegalArgumentException("El método del contrato no coincide con la intención aprobada");
        }
        SCVal[] args = call.getArgs();
        requireArgumentCount(function, args.length);
        if ("lock".equals(function) && !entry.create) {
            throw new IllegalArgumentException("Este escrow ya no acepta operaciones nuevas");
        }

        List<SorobanAuthorizationEntry> auth = operation.getAuth() == null
            ? Collections.emptyList()
            : operation.getAuth();
        if ("refund".equals(function)) {
            // `refund` no pide autorizacion de nadie: si trae una, no es la nuestra.
            if (!auth.isEmpty()) throw new IllegalArgumentException("El reembolso no lleva autorizaciones");
            return;
        }
        if (auth.size() != 1) throw new IllegalArgumentException("Se esperaba una sola autorización");
        requireAuthorizer(auth.get(0).getCredentials(), account);

        SorobanAuthorizedInvocation root = auth.get(0).getRootInvocation();
        InvokeContractArgs rootFn = contractFn(root);
        if (!contractId.equals(Address.fromSCAddress(rootFn.getContractAddress()).toString())
            || !function.equals(symbol(rootFn))
            || !sameArgs(rootFn.getArgs(), args)) {
            throw new IllegalArgumentException("La autorización no corresponde a la llamada");
        }

        SorobanAuthorizedInvocation[] subs = root.getSubInvocations();
        if (!"lock".equals(function)) {
            if (subs.length != 0) throw new IllegalArgumentException("La autorización lleva llamadas extra");
            return;
        }

        // lock: quien bloquea es quien firma, y autoriza una sola transferencia de
        // monto + comision hacia este contrato, en el SAC de este contrato.
        if (!account.equals(Scv.fromAddress(args[0]).toString())) {
            throw new IllegalArgumentException("Quien bloquea no es esta cuenta");
        }
        if (subs.length != 1) throw new IllegalArgumentException("El bloqueo lleva llamadas extra");
        InvokeContractArgs transfer = contractFn(subs[0]);
        BigInteger total = Scv.fromInt128(args[2]).add(Scv.fromInt128(args[3]));
        SCVal[] expected = new SCVal[] {
            args[0],
            Scv.toAddress(entry.contract),
            Scv.toInt128(total),
        };
        if (!entry.sac.equals(Address.fromSCAddress(transfer.getContractAddress()).toString())
            || !"transfer".equals(symbol(transfer))
            || !sameArgs(transfer.getArgs(), expected)
            || subs[0].getSubInvocations().length != 0) {
            throw new IllegalArgumentException("La transferencia del bloqueo no coincide");
        }
    }

    private static void requireAuthorizer(SorobanCredentials credentials, String account) {
        SorobanCredentialsType kind = credentials.getDiscriminant();
        if (kind == SorobanCredentialsType.SOROBAN_CREDENTIALS_SOURCE_ACCOUNT) return;
        if (kind == SorobanCredentialsType.SOROBAN_CREDENTIALS_ADDRESS
            && account.equals(Address.fromSCAddress(credentials.getAddress().getAddress()).toString())) {
            return;
        }
        throw new IllegalArgumentException("La autorización es de otra cuenta");
    }

    private static InvokeContractArgs contractFn(SorobanAuthorizedInvocation invocation) {
        if (invocation.getFunction().getDiscriminant()
            != SorobanAuthorizedFunctionType.SOROBAN_AUTHORIZED_FUNCTION_TYPE_CONTRACT_FN) {
            throw new IllegalArgumentException("La autorización no es una llamada de contrato");
        }
        return invocation.getFunction().getContractFn();
    }

    private static String symbol(InvokeContractArgs call) {
        return new String(call.getFunctionName().getSCSymbol().getBytes(), StandardCharsets.UTF_8);
    }

    private static boolean sameArgs(SCVal[] a, SCVal[] b) {
        if (a.length != b.length) return false;
        try {
            for (int i = 0; i < a.length; i++) {
                if (!a[i].toXdrBase64().equals(b[i].toXdrBase64())) return false;
            }
        } catch (IOException error) {
            return false;
        }
        return true;
    }
}
