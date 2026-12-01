// src/auth/email_links.hpp
// Enlaces de un solo uso enviados por correo: confirmar la cuenta y recuperar la contraseña.
#pragma once
#include <pqxx/pqxx>
#include <string>
#include "mail/mailer.hpp"

namespace auth::links {

std::string random_token();                  // 64 caracteres hex
std::string sha256_hex(const std::string& s);
bool        is_hex64(const std::string& s);
std::string base_url();                      // APP_URL sin "/" final; nunca el header Host

// Manda el mail en segundo plano (la respuesta tarda lo mismo exista o no la cuenta).
// Sin correo configurado: con MAIL_PROVIDER=log escribe el enlace (pruebas); si no, no lo muestra.
void send_in_background(const mail::Message& m, const std::string& link, const std::string& tag);

// REG-HAL-57: crea el enlace para confirmar el correo y lo manda. Máximo 3 por hora por cuenta.
void queue_verification(pqxx::work& tx, const std::string& user_id, const std::string& email);

} // namespace auth::links
