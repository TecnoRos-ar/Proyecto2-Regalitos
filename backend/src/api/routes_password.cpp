// src/api/routes_password.cpp
// Recuperación de contraseña: "¿Olvidaste tu contraseña?" + enlace por mail.
#include <crow.h>
#include <sodium.h>
#include <nlohmann/json.hpp>
#include <iostream>
#include <thread>

#include "db/pool.hpp"
#include "auth/crypto.hpp"
#include "auth/user_repo.hpp"
#include "auth/middleware.hpp"
#include "mail/mailer.hpp"
#include "auth/email_links.hpp"
#include "config.hpp"

using njson = nlohmann::json;

static const int RESET_TTL_MIN      = 30;  // validez del enlace
// REG-HAL-47: el tope es por cuenta y conexión, así alguien que conoce el
// correo no deja al dueño sin enlace; el tope por cuenta frena el abuso masivo.
static const int MAX_PER_HOUR_IP    = 3;   // pedidos por cuenta y por IP por hora
static const int MAX_PER_HOUR       = 10;  // pedidos por cuenta por hora (todas las IP)
static const size_t MIN_PASSWORD_LEN = 8;  // igual que el alta de usuarios

using auth::links::base_url;
using auth::links::is_hex64;
using auth::links::random_token;
using auth::links::sha256_hex;

static mail::Message reset_email(const std::string& to, const std::string& link) {
    mail::Message m;
    m.to = to;
    m.subject = "Recuperá tu contraseña de Regalitos";
    m.text =
        "Hola,\n\n"
        "Recibimos un pedido para cambiar la contraseña de tu cuenta de Regalitos.\n"
        "Para elegir una nueva, abrí este enlace (vence en " +
        std::to_string(RESET_TTL_MIN) + " minutos):\n\n" + link + "\n\n"
        "Si no lo pediste vos, ignorá este mail: tu contraseña no cambia.\n";
    m.html =
        "<div style=\"font-family:system-ui,sans-serif;font-size:15px;color:#182036;"
        "max-width:480px\">"
        "<h2 style=\"margin:0 0 12px\">Recuperá tu contraseña</h2>"
        "<p>Recibimos un pedido para cambiar la contraseña de tu cuenta de Regalitos.</p>"
        "<p><a href=\"" + link + "\" style=\"display:inline-block;background:#2B78C9;"
        "color:#fff;padding:12px 18px;border-radius:10px;text-decoration:none;"
        "font-weight:600\">Elegir una contraseña nueva</a></p>"
        "<p style=\"color:#5B6480;font-size:13px\">El enlace vence en " +
        std::to_string(RESET_TTL_MIN) + " minutos y sirve una sola vez.<br>"
        "Si no lo pediste vos, ignorá este mail: tu contraseña no cambia.</p></div>";
    return m;
}

void register_password_routes(crow::SimpleApp& app, ConnectionPool& pool) {

    // Paso 1: pedir el enlace. Siempre responde lo mismo, exista o no el
    // email, para no revelar qué cuentas están registradas.
    CROW_ROUTE(app, "/api/auth/password/forgot").methods("POST"_method)
    ([&pool](const crow::request& req) {
        auto body = njson::parse(req.body, nullptr, false);
        if (body.is_discarded() || !body.is_object()) return crow::response{400};
        auto email = body.value("email", "");
        if (email.empty())
            return crow::response{400, R"({"error":"email requerido"})"};

        auto generic = [] {
            return crow::response{200,
                R"({"ok":true,"message":"Si el email está registrado, te enviamos un enlace para cambiar la contraseña."})"};
        };

        std::string token, to_email;
        {
            auto conn = pool.acquire();
            pqxx::work tx{*conn};
            auto u = auth::find_by_email(tx, email);
            if (!u || !u->active) { tx.commit(); return generic(); }

            auto rc = db::exec(tx,
                "SELECT count(*), count(*) FILTER (WHERE requested_ip = $2) "
                "FROM password_resets "
                "WHERE user_id = $1 AND created_at > now() - interval '1 hour'",
                u->id, auth::client_ip(req));
            if (rc[0][0].as<int>() >= MAX_PER_HOUR || rc[0][1].as<int>() >= MAX_PER_HOUR_IP) {
                tx.commit(); return generic();
            }

            token = random_token();
            to_email = u->email;
            // Un enlace nuevo anula los anteriores que no se usaron.
            db::exec(tx,
                "UPDATE password_resets SET used_at = now() "
                "WHERE user_id = $1 AND used_at IS NULL", u->id);
            db::exec(tx,
                "INSERT INTO password_resets (user_id, token_hash, expires_at, requested_ip) "
                "VALUES ($1, $2, now() + make_interval(mins => $3), $4)",
                u->id, sha256_hex(token), RESET_TTL_MIN, auth::client_ip(req));
            auth::log_audit(tx, u->id, "password_reset_requested",
                            {{"ip", auth::client_ip(req)}});
            tx.commit();
        }

        auto base = base_url();
        if (base.empty()) {
            std::cerr << "[password-reset] Falta APP_URL: no se puede armar el enlace.\n";
            return generic();
        }
        auto link = base + "/reset?token=" + token;
        auto msg  = reset_email(to_email, link);

        auth::links::send_in_background(msg, link, "password-reset");

        return generic();
    });

    // Paso 2: elegir la contraseña nueva con el token del enlace.
    CROW_ROUTE(app, "/api/auth/password/reset").methods("POST"_method)
    ([&pool](const crow::request& req) {
        auto body = njson::parse(req.body, nullptr, false);
        if (body.is_discarded() || !body.is_object()) return crow::response{400};
        auto token = body.value("token", "");
        auto pass  = body.value("password", "");

        auto invalid = [] {
            return crow::response{400,
                R"({"error":"El enlace no es válido o ya venció. Pedí uno nuevo."})"};
        };
        if (!is_hex64(token)) return invalid();
        if (pass.size() < MIN_PASSWORD_LEN || db::is_blank(pass))
            return crow::response{400,
                R"({"error":"La contraseña tiene que tener al menos 8 caracteres."})"};

        auto new_hash = auth::crypto::hash_password(pass);

        auto conn = pool.acquire();
        pqxx::work tx{*conn};
        auto r = db::exec(tx,
            "SELECT pr.user_id FROM password_resets pr "
            "JOIN users u ON u.id = pr.user_id "
            "WHERE pr.token_hash = $1 AND pr.used_at IS NULL "
            "  AND pr.expires_at > now() AND u.active "
            "FOR UPDATE OF pr",
            sha256_hex(token));
        if (r.empty()) return invalid();
        auto user_id = r[0][0].as<std::string>();

        // password_changed_at = now() cierra las sesiones abiertas antes del cambio.
        db::exec(tx,
            "UPDATE users SET password_hash = $1, password_changed_at = now(), "
            "email_verified = true, session_version = session_version + 1 WHERE id = $2",
            new_hash, user_id);
        db::exec(tx, "DELETE FROM login_failures WHERE user_id = $1", user_id);
        db::exec(tx,
            "UPDATE password_resets SET used_at = now() "
            "WHERE user_id = $1 AND used_at IS NULL", user_id);
        auth::log_audit(tx, user_id, "password_reset_completed",
                        {{"ip", auth::client_ip(req)}});
        tx.commit();

        return crow::response{200, R"({"ok":true})"};
    });

    // REG-HAL-57: confirmar el correo con el enlace que llegó al registrarse.
    CROW_ROUTE(app, "/api/auth/verify").methods("POST"_method)
    ([&pool](const crow::request& req) {
        auto body = njson::parse(req.body, nullptr, false);
        if (body.is_discarded() || !body.is_object()) return crow::response{400};
        auto token = body.value("token", "");
        auto invalid = [] {
            return crow::response{400,
                R"({"error":"El enlace no es válido o ya venció. Intentá entrar y te mandamos uno nuevo."})"};
        };
        if (!is_hex64(token)) return invalid();
        auto conn = pool.acquire();
        pqxx::work tx{*conn};
        auto r = db::exec(tx,
            "UPDATE email_verifications SET used_at = now() "
            "WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now() RETURNING user_id",
            sha256_hex(token));
        if (r.empty()) return invalid();
        auto user_id = r[0][0].as<std::string>();
        db::exec(tx, "UPDATE users SET email_verified = true WHERE id = $1", user_id);
        auth::log_audit(tx, user_id, "email.verified", {{"ip", auth::client_ip(req)}});
        tx.commit();
        return crow::response{200, R"({"ok":true})"};
    });
}
