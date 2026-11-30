// src/mail/mailer.hpp
#pragma once
#include <string>

namespace mail {

struct Message {
    std::string to;
    std::string subject;
    std::string html;
    std::string text;
};

// true si hay un proveedor configurado (MAIL_PROVIDER + MAIL_API_KEY + MAIL_FROM).
bool configured();

// Envía el mail. Devuelve true si el proveedor lo aceptó.
// Variables de entorno:
//   MAIL_PROVIDER  resend | brevo (API HTTPS) | smtp (ej. Gmail)
//   MAIL_FROM      remitente, ej: "Regalitos <no-reply@tudominio.com>"
//   MAIL_API_KEY   clave de API (resend/brevo) o contraseña SMTP
//   MAIL_API_URL   (opcional) reemplaza la URL de la API, para pruebas
// Solo smtp (Gmail: cuenta con verificación en 2 pasos + "contraseña de aplicación"):
//   MAIL_SMTP_URL  por defecto smtps://smtp.gmail.com:465
//   MAIL_SMTP_USER usuario; por defecto el correo de MAIL_FROM
//   MAIL_SMTP_TLS  required (por defecto) | none (solo pruebas locales)
bool send(const Message& m, std::string& error);

} // namespace mail
