import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';

/**
 * Placeholder for OktaGuard and UamPermissionGuard.
 * Lets every request through and attaches a fixed POC user.
 */
@Injectable()
export class StubAuthGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest();
    request.user = { id: 'poc-user', name: 'POC User' };
    return true;
  }
}
