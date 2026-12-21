import { Module } from '@nestjs/common';
import { MembershipsController } from './memberships.controller';
import { MembershipsService } from './memberships.service';
import { RolesController } from './roles.controller';
import { RolesService } from './roles.service';
import { AuthModule } from './auth.module';

@Module({
  imports: [AuthModule],
  controllers: [MembershipsController, RolesController],
  providers: [MembershipsService, RolesService],
})
export class MembershipsModule {}
