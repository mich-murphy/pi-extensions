//! Forwarding local and remote requests, delivery permits, replies and retirement.
use super::{
    AnswerOutcome, BufferClass, ConnectionId, Daemon, Forward, ForwardPermit, Instant,
    MAX_LOCAL_OPERATIONS, MAX_OPERATIONS, OPERATION_TIMEOUT, Permission, Value, encoded_length,
    json, matches_result, member, random_id, wire,
};

impl Daemon {
    pub(super) fn destination(
        &self,
        origin: ConnectionId,
        target: &Value,
        scope: &str,
    ) -> Option<ConnectionId> {
        self.clients
            .iter()
            .find(|(_, client)| {
                !client.failed
                    && !client.closing
                    && client.descriptor.as_ref().is_some_and(|descriptor| {
                        descriptor["peer"] == *target && self.eligible(origin, descriptor, scope)
                    })
            })
            .map(|(id, _)| *id)
    }

    pub(super) fn route(&mut self, origin: ConnectionId, request: &Value) -> Option<ConnectionId> {
        let target = &request["to"];
        let scope = request["scopeId"].as_str().unwrap_or("");
        // Deny before looking up existence, so policy failures cannot probe hidden routes.
        let machine = target["machineId"].as_str().unwrap_or("");
        let remote_origin = self.is_remote(origin);
        let authorized = if remote_origin {
            let refusal = if machine == self.config.machine_id {
                self.remote_admits(origin, request, scope)
                    .err()
                    .map(crate::replies::Denied::reason)
            } else {
                Some("transit")
            };
            if let Some(reason) = refusal {
                self.audit_refusal(origin, request, reason);
            }
            refusal.is_none()
        } else {
            // Another machine's gateway decides what reaches its sessions.
            self.descriptor(origin)
                .is_some_and(|own| member(own, scope))
                && (machine != self.config.machine_id
                    || self.config.permits(machine, scope, Permission::Push))
        };
        if !authorized {
            self.reject(origin, request, "forbidden", None);
            return None;
        }
        if request["message"]
            .get("replyTo")
            .is_some_and(|reply| reply["sender"] != request["to"])
        {
            self.reject(origin, request, "invalid_correlation", None);
            return None;
        }
        let destination = if remote_origin {
            self.clients
                .iter()
                .find(|(_, client)| {
                    !client.failed
                        && !client.closing
                        && client.descriptor.as_ref().is_some_and(|descriptor| {
                            descriptor["peer"] == *target && member(descriptor, scope)
                        })
                })
                .map(|(id, _)| *id)
        } else {
            // An answer may go to a remote session this node never received in a roster (the
            // remote holds only `reply` here): it travels to the linked machine, whose gateway
            // admits it only for a message that session sent this one.
            let answer = request["message"].get("replyTo").is_some();
            self.destination(origin, target, scope).or_else(|| {
                self.remote_id().filter(|id| {
                    self.remote_descriptor(*id, target)
                        .is_some_and(|descriptor| member(descriptor, scope))
                        || (answer && self.linked_machine(*id) == Some(machine))
                })
            })
        };
        let Some(destination) = destination else {
            let code = if !remote_origin && self.link_down(machine) {
                "link_down"
            } else {
                "no_route"
            };
            self.reject(origin, request, code, None);
            return None;
        };
        Some(destination)
    }

    pub(super) fn forward(&mut self, origin: ConnectionId, request: Value) {
        let Some(destination) = self.route(origin, &request) else {
            return;
        };
        let remote_origin = self.is_remote(origin);
        if self.forwards.len() >= MAX_OPERATIONS
            || (!remote_origin
                && self
                    .forwards
                    .values()
                    .filter(|forward| forward.origin == origin)
                    .count()
                    >= MAX_LOCAL_OPERATIONS)
        {
            self.reject(origin, &request, "overloaded", Some("operations"));
            return;
        }
        let Ok(rid) = random_id() else {
            self.reject(origin, &request, "unavailable", None);
            return;
        };
        let sender = if remote_origin {
            request["from"].clone()
        } else {
            self.descriptor(origin)
                .map_or(Value::Null, |descriptor| descriptor["peer"].clone())
        };
        let retained = encoded_length(&request).unwrap_or(wire::MAX_BODY);
        let Ok(reservation) = self.buffers.reserve(origin, BufferClass::Data, retained) else {
            self.reject(origin, &request, "overloaded", Some("buffers"));
            return;
        };
        let Some(hop) = crate::deadline::hop(&request["budgetMs"], OPERATION_TIMEOUT) else {
            drop(reservation);
            self.events
                .emit("expired", json!({"event":"expired","remote":remote_origin}));
            self.reject(origin, &request, "expired", None);
            return;
        };
        let deadline = Instant::now() + hop.wait;
        let start_by = deadline - crate::deadline::HOP_RESERVE;
        let mut forwarded = request.clone();
        forwarded["rid"] = Value::from(rid.clone());
        forwarded["budgetMs"] = Value::from(hop.forward_ms);
        forwarded["from"] = sender;
        if !self.is_remote(destination) {
            forwarded["op"] = Value::from("deliver");
        }
        if encoded_length(&forwarded).is_none_or(|length| {
            length + if self.is_remote(destination) { 3 } else { 0 } > wire::MAX_BODY
        }) {
            drop(reservation);
            self.reject(origin, &request, "delivery_too_large", None);
            return;
        }
        // Record what a `reply`-only remote may answer before the message can reach it.
        let Some(recorded) = self.record_for(origin, destination, &forwarded["from"], &request)
        else {
            drop(reservation);
            return;
        };
        let source = self.delivery_permit(origin, destination, &forwarded);
        if let Some(remote) = self
            .clients
            .get(&destination)
            .and_then(|client| client.remote.as_ref())
        {
            remote.refs.compress(&mut forwarded);
        }
        if !self.queue_authorized(
            destination,
            &forwarded,
            BufferClass::Data,
            None,
            source,
            Some(start_by),
        ) {
            if recorded {
                self.unrecord_sent(destination, &self.descriptor_peer(origin), &request);
            }
            drop(reservation);
            self.reject(origin, &request, "overloaded", Some("buffers"));
            return;
        }
        if remote_origin {
            self.reserve_remote_answer(origin, &request, &rid);
        }
        self.forwards.insert(
            rid,
            Forward {
                origin,
                destination,
                request,
                deadline,
                reservation,
            },
        );
    }

    pub(super) fn delivery_permit(
        &self,
        origin: ConnectionId,
        destination: ConnectionId,
        forwarded: &Value,
    ) -> Option<ForwardPermit> {
        let mut source = self.forward_permit(origin, &forwarded["from"])?;
        if let Some(target) = self.forward_permit(destination, &forwarded["to"]) {
            source.bind_target(target);
        }
        Some(source)
    }

    pub(super) fn forward_permit(&self, id: ConnectionId, peer: &Value) -> Option<ForwardPermit> {
        let client = self.clients.get(&id)?;
        if let Some(remote) = &client.remote {
            // A session never advertised in a roster (a reply-only remote) is bound to the link.
            let mut permit = remote
                .roster
                .iter()
                .find(|(descriptor, _, _)| descriptor["peer"] == *peer)
                .map_or_else(|| client.source.permit(), |(_, _, epoch)| epoch.permit());
            permit.bind_authority(client.source.permit());
            Some(permit)
        } else {
            Some(client.source.permit())
        }
    }

    pub(super) fn reply(&mut self, id: ConnectionId, mut response: Value) {
        let rid = response["rid"].as_str().unwrap_or("");
        let Some(forward) = self.forwards.get(rid) else {
            return;
        }; // structurally valid retired controls allocate nothing
        let expected_op = if self.is_remote(forward.destination) {
            "send"
        } else {
            "deliver"
        };
        if id != forward.destination
            || response["forOp"] != expected_op
            || !matches_result(forward, &response["outcome"])
        {
            // A malformed/misbound receipt cannot authoritatively deny possible admission.
            let rid = rid.to_owned();
            self.retire(&rid, "protocol_error");
            self.fail(id);
            return;
        }
        let Some(forward) = self.forwards.remove(rid) else {
            return;
        };
        let answer_outcome = match response["outcome"]["tag"].as_str() {
            Some("admitted") => AnswerOutcome::Admitted,
            Some("not_admitted") => AnswerOutcome::Refused,
            _ => AnswerOutcome::Unknown,
        };
        self.settle_remote_answer(forward.origin, &forward.request, rid, answer_outcome);
        self.respond(forward.origin, &forward.request, response["outcome"].take());
        drop(forward.reservation);
    }

    pub(super) fn retire(&mut self, rid: &str, code: &str) {
        let Some(forward) = self.forwards.remove(rid) else {
            return;
        };
        self.settle_remote_answer(
            forward.origin,
            &forward.request,
            rid,
            AnswerOutcome::Unknown,
        );
        let outcome =
            json!({"tag":"unknown","messageId":forward.request["message"]["id"],"code":code});
        self.respond(forward.origin, &forward.request, outcome);
        drop(forward.reservation);
    }
    pub(super) fn withdraw(&mut self, id: ConnectionId) {
        let remote = self
            .clients
            .get_mut(&id)
            .and_then(|client| client.remote.as_mut())
            .map(|remote| std::mem::take(&mut remote.roster));
        if let Some(roster) = remote {
            for (descriptor, charge, epoch) in roster {
                epoch.withdraw();
                self.publish(&descriptor, "remove");
                drop(charge);
            }
        }
        if let Some(client) = self.clients.get(&id) {
            client.source.withdraw();
        }
        let descriptor = self
            .clients
            .get_mut(&id)
            .and_then(|client| client.descriptor.take());
        if let Some(descriptor) = descriptor {
            self.publish(&descriptor, "remove");
        }
    }
}
